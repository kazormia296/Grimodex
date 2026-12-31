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
import {
  bindExistingCodexEntityProposal,
  createNewBindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { CodexEntityProposalReview } from "./CodexEntityProposalReview";
import { CodexStructureExtractionProgress } from "./CodexStructureExtractionProgress";
import { CodexIdentityRuleExcludedError } from "./extraction/blockedReasons";
import {
  bulkApproveSafeCodexStructureProposals,
  decideCodexStructureProposal,
} from "./codexStructureExtractionApi";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexEntityReviewProposal,
  type CodexStructureExtractionReviewProjection,
} from "./codexStructureExtractionStore";

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMocks }));

// The bulk-approve button now calls the async persistence-aware API instead of
// a synchronous store method. Keep the rest of the module real (importOriginal)
// and stub only the bulk approve so it resolves after flipping the safe
// proposals to "approved" in the shared store — no Native backend needed.
vi.mock("./codexStructureExtractionApi", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./codexStructureExtractionApi")>();
  return {
    ...actual,
    decideCodexStructureProposal: vi.fn(async () => {}),
    bulkApproveSafeCodexStructureProposals: vi.fn(async () => {
      const { useCodexStructureExtractionStore } =
        await import("./codexStructureExtractionStore");
      const state = useCodexStructureExtractionStore.getState();
      const projection = state.projection;
      if (!projection) {
        return {
          approved: 0,
          approvedCreateNew: 0,
          approvedBindExisting: 0,
          failed: [],
          excluded: [],
        };
      }
      state.setProjection({
        ...projection,
        proposals: projection.proposals.map((proposal) => ({
          ...proposal,
          status: "approved" as const,
        })),
      });
      return {
        approved: projection.proposals.length,
        approvedCreateNew: projection.proposals.length,
        approvedBindExisting: 0,
        failed: [],
        excluded: [],
      };
    }),
  };
});

function reviewProposal(
  overrides: Partial<CodexEntityReviewProposal> = {},
): CodexEntityReviewProposal {
  const proposal = createNewBindCodexEntityProposal(
    {
      narrativeEntityId: "ne-1",
      canonicalName: "ライカ",
      aliases: [{ surface: "灰の目", status: "explicit" }],
      coarseClass: "person",
      typeResolution: { status: "resolved", typeRef: "T0001" },
      binding: {
        kind: "create-new",
        entry: {
          name: "ライカ",
          aliases: ["灰の目"],
          summary: "騎士見習い",
        },
      },
    },
    { proposalId: "proposal-1" },
  );
  return {
    proposalId: "proposal-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "ライカ",
    proposal,
    evidence: [
      {
        anchorId: "anchor-1",
        quote: "ライカは槍を構えた",
        documentRef: "D000001",
        sceneId: "scene-1",
        sceneTitle: "教会籠城",
        method: "exact",
      },
    ],
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "create-new",
      typeStatus: "resolved",
      evidenceMethods: ["exact"],
      hasExistingCandidates: false,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
    ...overrides,
  };
}

function projection(
  proposals: CodexEntityReviewProposal[],
): CodexStructureExtractionReviewProjection {
  return {
    runId: "run-1",
    projectId: "project-a",
    workspacePath: "/workspace-a",
    openRevision: 1,
    proposalSetId: "ps-1",
    status: "completed",
    coverage: {
      mode: "partial",
      windowCount: 4,
      completedWindows: 3,
      gaps: [{ sourceRef: "src-a", reason: "Window 失敗" }],
    },
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 3,
      failed: 1,
      cancelled: 0,
    },
    proposals,
    relationProposals: [],
    baseDetailProposals: [],
    phaseProposals: [],
    entityCount: proposals.length,
    relationCount: 0,
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 1,
    approvedCount: 0,
    catalog: null,
    existingRelations: [],
  };
}

describe("CodexStructureExtractionProgress", () => {
  it("shows window progress, entity counts, and gaps", () => {
    render(
      <CodexStructureExtractionProgress
        coverage={{
          windowCount: 4,
          completedWindows: 3,
          gaps: [{ reason: "Window 失敗", sourceRef: "src-a" }],
        }}
        taskCounts={{
          queued: 0,
          running: 0,
          completed: 3,
          failed: 1,
          cancelled: 0,
        }}
        entityCount={8}
        relationCount={2}
        unresolvedCount={1}
      />,
    );
    expect(screen.getByText(/解析 3\/4 Window/)).toBeInTheDocument();
    expect(screen.getByText(/1件の範囲欠落/)).toBeInTheDocument();
    expect(
      screen.getByText(/Entity 8 \/ Relation 2 \/ 未解決 1/),
    ).toBeInTheDocument();
  });
});

describe("CodexEntityProposalReview", () => {
  beforeEach(() => {
    resetCodexStructureExtractionStoreForTests();
  });

  it("renders list + detail with evidence and supports safe bulk approve", async () => {
    useCodexStructureExtractionStore
      .getState()
      .setProjection(projection([reviewProposal()]));
    render(<CodexEntityProposalReview />);

    expect(
      screen.getByTestId("codex-entity-proposal-review"),
    ).toBeInTheDocument();
    expect(screen.getByText("Entity Proposal")).toBeInTheDocument();
    expect(screen.getByDisplayValue("ライカ")).toBeInTheDocument();
    expect(screen.getByText(/「ライカは槍を構えた」/)).toBeInTheDocument();
    expect(screen.getByText(/Alias: 灰の目/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("codex-bulk-approve-safe"));
    expect(bulkApproveSafeCodexStructureProposals).toHaveBeenCalled();
    await waitFor(() => {
      expect(
        useCodexStructureExtractionStore.getState().projection?.proposals[0]
          ?.status,
      ).toBe("approved");
    });
  });
});

describe("CodexEntityProposalReview: 完全一致の既存への結び付け", () => {
  const catalog = {
    entities: [
      {
        ref: "K0003",
        sourceKey: "entry-riku",
        name: "リク",
        typeRef: "T0001",
        expectedVersion: 1,
        aliases: [] as string[],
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
  };

  function bindProposal(
    overrides: Partial<CodexEntityReviewProposal> = {},
  ): CodexEntityReviewProposal {
    return reviewProposal({
      proposalId: "bind-1",
      displayTitle: "リク",
      proposal: bindExistingCodexEntityProposal(
        {
          narrativeEntityId: "ne-bind",
          canonicalName: "リク",
          aliases: [],
          coarseClass: "person",
          typeResolution: { status: "resolved", typeRef: "T0001" },
          binding: {
            kind: "bind-existing",
            entityRef: "K0003",
            enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
          },
        },
        { proposalId: "bind-1" },
      ),
      safety: buildCodexEntityProposalSafetyFlags({
        bindingKind: "bind-existing",
        typeStatus: "resolved",
        evidenceMethods: ["exact"],
        hasExistingCandidates: true,
        hasProperNameMention: true,
        aliasesAllExplicit: true,
      }),
      ...overrides,
    });
  }

  beforeEach(() => {
    resetCodexStructureExtractionStoreForTests();
    toastMocks.warning.mockClear();
    toastMocks.success.mockClear();
    vi.mocked(bulkApproveSafeCodexStructureProposals).mockClear();
  });

  function publish(proposals: CodexEntityReviewProposal[]) {
    useCodexStructureExtractionStore
      .getState()
      .setProjection({ ...projection(proposals), catalog });
  }

  it.each([
    [
      { learnedRuleChanged: true },
      "覚えた規則が変わっています。もう一度解析してください",
    ],
    [
      { identityRuleExcluded: true },
      "この表記は、覚えた規則でこの項目への結び付けから除外されています。もう一度解析してください。",
    ],
    [
      { identityRuleExcluded: true, learnedRuleChanged: true },
      "この表記は、覚えた規則でこの項目への結び付けから除外されています。もう一度解析してください。",
    ],
  ] as const)(
    "規則で止まった提案 %j は、まとめて承認の件数に入れず、承認だけを押せない",
    (flag, reason) => {
      publish([reviewProposal(), bindProposal(flag)]);
      useCodexStructureExtractionStore.getState().selectProposal("bind-1");
      render(<CodexEntityProposalReview />);
      expect(screen.getByTestId("codex-bulk-approve-safe")).toHaveTextContent(
        "(1)",
      );
      const card = screen.getByTestId("codex-entity-proposal-card-bind-1");
      expect(
        within(card).getByTestId("codex-entity-rule-changed-note"),
      ).toHaveTextContent(reason);
      expect(
        screen.getByTestId("codex-extraction-evidence-pane"),
      ).toHaveTextContent(reason);
      expect(within(card).getByText("⊘")).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "承認" })).toBeDisabled();
      expect(within(card).getByRole("button", { name: "拒否" })).toBeEnabled();
      expect(within(card).getByRole("button", { name: "保留" })).toBeEnabled();
    },
  );

  it.each([{ learnedRuleChanged: true }, { identityRuleExcluded: true }])(
    "承認済みの提案 %j には、規則による承認停止の表示を出さない",
    (flag) => {
      publish([bindProposal({ ...flag, status: "approved" })]);
      render(<CodexEntityProposalReview />);
      expect(
        screen.queryByTestId("codex-entity-rule-changed-note"),
      ).not.toBeInTheDocument();
    },
  );

  it("承認時に除外が見つかったら、除外の理由を表示する", async () => {
    publish([bindProposal()]);
    vi.mocked(decideCodexStructureProposal).mockRejectedValueOnce(
      new CodexIdentityRuleExcludedError("bind-1"),
    );
    render(<CodexEntityProposalReview readEntries={async () => []} />);
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenCalledWith(
        "この表記は、覚えた規則でこの項目への結び付けから除外されています。もう一度解析してください。",
      ),
    );
  });

  it("覚えた規則が食い違う提案には、決めていない間だけ理由と直し方を出し、承認は止めない", () => {
    publish([
      reviewProposal({ proposalId: "conflict-a", learnedRuleConflict: true }),
      reviewProposal({
        proposalId: "conflict-b",
        displayTitle: "ベルカ",
        learnedRuleConflict: true,
        status: "approved",
      }),
      reviewProposal({
        proposalId: "conflict-c",
        displayTitle: "リク",
        learnedRuleConflict: true,
        learnedRuleChanged: true,
      }),
      reviewProposal({ proposalId: "plain", displayTitle: "ソラ" }),
    ]);
    render(<CodexEntityProposalReview />);
    const card = screen.getByTestId("codex-entity-proposal-card-conflict-a");
    expect(
      within(card).getByTestId("codex-entity-rule-conflict-note"),
    ).toHaveTextContent(
      "覚えた規則が食い違っているため、規則を使わずに出しています。項目の詳細で、どれかを撤回してください",
    );
    expect(within(card).getByRole("button", { name: "承認" })).toBeEnabled();
    for (const id of ["conflict-b", "conflict-c", "plain"]) {
      expect(
        within(
          screen.getByTestId(`codex-entity-proposal-card-${id}`),
        ).queryByTestId("codex-entity-rule-conflict-note"),
      ).not.toBeInTheDocument();
    }
  });

  it("同じ名前の提案が複数ある時だけ、一覧の行に場面を出す（最初の場面名と残りの件数）", () => {
    const evidence = (
      anchorId: string,
      sceneId: string,
      sceneTitle: string,
    ) => ({
      anchorId,
      quote: "ライカは槍を構えた",
      documentRef: "D000001",
      sceneId,
      sceneTitle,
      method: "exact" as const,
    });
    publish([
      reviewProposal({
        proposalId: "split-a",
        evidence: [
          evidence("a1", "scene-1", "教会籠城"),
          evidence("a2", "scene-2", "雪原の追跡"),
          evidence("a3", "scene-1", "教会籠城"),
          evidence("a4", "scene-3", "港の夜"),
        ],
      }),
      reviewProposal({
        proposalId: "split-b",
        evidence: [evidence("b1", "scene-4", "峠の朝")],
      }),
      reviewProposal({
        proposalId: "alone",
        displayTitle: "リク",
        evidence: [evidence("c1", "scene-5", "森の入口")],
      }),
    ]);
    render(<CodexEntityProposalReview />);
    expect(
      within(
        screen.getByTestId("codex-entity-proposal-card-split-a"),
      ).getByTestId("codex-entity-scene-note"),
    ).toHaveTextContent("場面：教会籠城 ほか 2 件");
    expect(
      within(
        screen.getByTestId("codex-entity-proposal-card-split-b"),
      ).getByTestId("codex-entity-scene-note"),
    ).toHaveTextContent("場面：峠の朝");
    expect(
      within(
        screen.getByTestId("codex-entity-proposal-card-split-b"),
      ).getByTestId("codex-entity-scene-note"),
    ).not.toHaveTextContent("ほか");
    expect(
      within(
        screen.getByTestId("codex-entity-proposal-card-alone"),
      ).queryByTestId("codex-entity-scene-note"),
    ).not.toBeInTheDocument();
  });

  it("カードに不透明な ref でなく結び先の名前を出し、一括の件数を新規作成と結び付けに分けて出す", () => {
    publish([reviewProposal(), bindProposal()]);
    render(<CodexEntityProposalReview />);
    expect(screen.getByText("既存 · リク")).toBeInTheDocument();
    expect(screen.queryByText(/K0003/)).not.toBeInTheDocument();
    expect(
      screen.getByTestId("codex-bulk-approve-breakdown"),
    ).toHaveTextContent("新規作成 1 件・既存への結び付け 1 件");
    expect(screen.getByTestId("codex-bulk-approve-safe")).toHaveTextContent(
      "(2)",
    );
    expect(
      screen.getByText(
        "完全一致の既存への結び付け（一括承認の対象の見込み。承認の直前に今の Codex で確かめ直します）",
      ),
    ).toBeInTheDocument();
  });

  it("結び付けが一括の対象でない（別名の追加がある）ときは件数に数えない", () => {
    publish([
      bindProposal({
        proposal: bindExistingCodexEntityProposal(
          {
            narrativeEntityId: "ne-bind",
            canonicalName: "リク",
            aliases: [],
            coarseClass: "person",
            typeResolution: { status: "resolved", typeRef: "T0001" },
            binding: {
              kind: "bind-existing",
              entityRef: "K0003",
              enrichment: {
                aliasesToAdd: ["りっくん"],
                summary: { kind: "leave" },
              },
            },
          },
          { proposalId: "bind-1" },
        ),
      }),
    ]);
    render(<CodexEntityProposalReview />);
    expect(
      screen.queryByTestId("codex-bulk-approve-breakdown"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("codex-bulk-approve-safe")).toBeDisabled();
  });

  it("一括で通した結び付けを、取り込み前の見返す一覧に「表記 → 結び先の名前」で出す", () => {
    publish([
      bindProposal({ status: "approved", bulkApprovedExactBind: true }),
      reviewProposal({
        proposalId: "manual-1",
        status: "approved",
      }),
    ]);
    render(<CodexEntityProposalReview />);
    const list = screen.getByTestId("codex-bulk-bound-list");
    expect(list).toHaveTextContent("一括で通した結び付け（1）");
    expect(
      screen.getByTestId("codex-bulk-bound-item-bind-1"),
    ).toHaveTextContent("リク → リク");
    fireEvent.click(screen.getByTestId("codex-bulk-bound-item-bind-1"));
    expect(useCodexStructureExtractionStore.getState().selectedProposalId).toBe(
      "bind-1",
    );
  });

  it("一括で通した結び付けが無ければ一覧を出さない（手で承認したものは出さない）", () => {
    publish([
      bindProposal({ status: "approved", bulkApprovedExactBind: false }),
    ]);
    render(<CodexEntityProposalReview />);
    expect(
      screen.queryByTestId("codex-bulk-bound-list"),
    ).not.toBeInTheDocument();
  });

  it("承認前へ戻された（結び先が古くなった）結び付けに、承認し直しが要る旨を出す", () => {
    publish([bindProposal({ status: "deferred", staleBind: true })]);
    render(<CodexEntityProposalReview />);
    expect(
      screen.getByTestId("codex-entity-stale-bind-note"),
    ).toHaveTextContent("結び先が編集されたため");
  });

  it("結び先が見つからないために戻された結び付けは、承認し直しでなく却下へ誘導する（選び直しの経路は無い）", () => {
    publish([
      bindProposal({
        status: "deferred",
        staleBind: true,
        staleBindCause: "target-missing",
      }),
    ]);
    render(<CodexEntityProposalReview />);
    expect(
      screen.getByTestId("codex-entity-stale-bind-note"),
    ).toHaveTextContent("結び先の Entry が見つかりません");
  });

  it("一括承認に今の Codex の読み出しを渡し、外した件数を報告する", async () => {
    vi.mocked(bulkApproveSafeCodexStructureProposals).mockResolvedValueOnce({
      approved: 1,
      approvedCreateNew: 0,
      approvedBindExisting: 1,
      failed: [],
      excluded: [
        { proposalId: "b2", reason: "multiple-exact" },
        { proposalId: "b3", reason: "codex-unreadable" },
      ],
    });
    publish([bindProposal()]);
    const readEntries = vi.fn(async () => []);
    render(<CodexEntityProposalReview readEntries={readEntries} />);
    fireEvent.click(screen.getByTestId("codex-bulk-approve-safe"));
    expect(bulkApproveSafeCodexStructureProposals).toHaveBeenCalledWith({
      readEntries,
    });
    await waitFor(() => {
      expect(toastMocks.success).toHaveBeenCalled();
      expect(toastMocks.warning).toHaveBeenCalledTimes(2);
    });
    expect(toastMocks.warning.mock.calls.map(([message]) => message)).toEqual([
      "今の Codex を読めなかったため、結び付け 1 件は一括から外しました",
      "1 件の結び付けは、今の Codex では一括の条件を満たさないため、1 件ずつの確認に残しました",
    ]);
  });

  it("既存 Entry への結び付けを手で承認するときは、今の Codex を読んで今の版で承認する（読めなければ run 時点の版のまま）", async () => {
    publish([bindProposal({ status: "deferred", staleBind: true })]);
    const entries = [
      {
        id: "entry-riku",
        name: "リク",
        aliases: null,
        type: "character",
        version: 9,
      },
    ];
    const readEntries = vi
      .fn()
      .mockResolvedValueOnce(entries)
      .mockRejectedValueOnce(new Error("db down"));
    render(<CodexEntityProposalReview readEntries={readEntries} />);
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    await waitFor(() =>
      expect(decideCodexStructureProposal).toHaveBeenCalledWith({
        proposalId: "bind-1",
        status: "approved",
        entries,
      }),
    );
    expect(readEntries).toHaveBeenCalledWith("project-a");

    vi.mocked(decideCodexStructureProposal).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    await waitFor(() =>
      expect(decideCodexStructureProposal).toHaveBeenCalledWith({
        proposalId: "bind-1",
        status: "approved",
      }),
    );
  });

  describe("今の Codex を読む間の作業場", () => {
    beforeEach(() => {
      setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
      vi.mocked(decideCodexStructureProposal).mockClear();
      toastMocks.error.mockClear();
    });
    afterEach(() => setCurrentWorkspaceIdentity(null));

    /** 承認を押し、今の Codex の読みを meanwhile の後に終える。 */
    async function approveWhileReading(meanwhile: () => void) {
      publish([bindProposal({ status: "deferred" })]);
      let finish!: () => void;
      const readEntries = vi.fn(
        () =>
          new Promise<never[]>((resolve) => {
            finish = () => resolve([]);
          }),
      );
      render(<CodexEntityProposalReview readEntries={readEntries} />);
      fireEvent.click(screen.getByRole("button", { name: "承認" }));
      expect(readEntries).toHaveBeenCalledTimes(1);
      meanwhile();
      await act(async () => finish());
    }

    it.each([
      { label: "別の path", next: { path: "/copy", openRevision: 1 } },
      { label: "開き直し", next: { path: "/w", openRevision: 2 } },
    ])("替わったら（$label）、承認を送らず、知らせない", async ({ next }) => {
      await approveWhileReading(() => setCurrentWorkspaceIdentity(next));
      expect(decideCodexStructureProposal).not.toHaveBeenCalled();
      expect(toastMocks.error).not.toHaveBeenCalled();
    });

    it("作業場の切替で中止した後は、戻って押し直せる", async () => {
      await approveWhileReading(() => setCurrentWorkspaceIdentity(null));
      setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
      const approve = screen.getByRole("button", { name: "承認" });
      expect(approve).toBeEnabled();
      await act(async () =>
        screen.getByRole("button", { name: "拒否" }).click(),
      );
      expect(decideCodexStructureProposal).toHaveBeenCalledExactlyOnceWith({
        proposalId: "bind-1",
        status: "rejected",
      });
    });

    it("同じなら、承認を 1 回送る", async () => {
      await approveWhileReading(() => {});
      expect(decideCodexStructureProposal).toHaveBeenCalledTimes(1);
    });
  });

  it("再描画の前に同じ行や一括の入口に来ても判断を重ねず、入力も受け付けない", async () => {
    publish([bindProposal(), reviewProposal()]);
    vi.mocked(decideCodexStructureProposal).mockClear();
    const readEntries = vi.fn(async () => {
      const row = within(
        screen.getByTestId("codex-entity-proposal-card-bind-1"),
      );
      for (const name of ["承認", "拒否", "保留"]) {
        row.getByRole("button", { name }).click();
      }
      screen.getByTestId("codex-bulk-approve-safe").click();
      fireEvent.change(screen.getByTestId("codex-entity-name-input"), {
        target: { value: "後の入力" },
      });
      return [];
    });
    render(<CodexEntityProposalReview readEntries={readEntries} />);
    await act(async () =>
      screen.getAllByRole("button", { name: "承認" })[0].click(),
    );
    expect(readEntries).toHaveBeenCalledTimes(1);
    expect(bulkApproveSafeCodexStructureProposals).not.toHaveBeenCalled();
    expect(decideCodexStructureProposal).toHaveBeenCalledExactlyOnceWith({
      proposalId: "bind-1",
      status: "approved",
      entries: [],
    });
    expect(screen.getByTestId("codex-entity-name-input")).toHaveValue("リク");
  });

  it("一括承認の再描画前と開き直し後も対象行の判断を止め、失敗後は戻す", async () => {
    publish([reviewProposal(), bindProposal({ status: "deferred" })]);
    const decide = vi.mocked(decideCodexStructureProposal).mockClear();
    const reject = (id: string) =>
      within(screen.getByTestId(`codex-entity-proposal-card-${id}`)).getByRole(
        "button",
        { name: "拒否" },
      );
    let fail!: () => void;
    vi.mocked(bulkApproveSafeCodexStructureProposals).mockImplementationOnce(
      () =>
        new Promise((_, rejectBulk) => {
          fail = () => rejectBulk(new Error("save failed"));
          reject("proposal-1").click();
        }),
    );
    const view = render(<CodexEntityProposalReview />);
    fireEvent.click(screen.getByTestId("codex-bulk-approve-safe"));
    view.unmount();
    render(<CodexEntityProposalReview />);
    expect.soft(reject("proposal-1")).toBeDisabled();
    expect.soft(reject("bind-1")).toBeEnabled();
    await act(async () => fail());
    expect(decide).not.toHaveBeenCalled();
    expect(reject("proposal-1")).toBeEnabled();
  });

  it.each(["送信失敗", "中止"])(
    "個別承認の%sの後に全操作を戻し、保留を受け付ける",
    async (outcome) => {
      publish([reviewProposal()]);
      const decide = vi.mocked(decideCodexStructureProposal).mockClear();
      if (outcome === "中止") decide.mockResolvedValueOnce(false);
      else decide.mockRejectedValueOnce(new Error("send failed"));
      render(<CodexEntityProposalReview />);
      await act(async () =>
        screen.getByRole("button", { name: "承認" }).click(),
      );
      for (const name of ["承認", "拒否", "保留"]) {
        expect(screen.getByRole("button", { name })).toBeEnabled();
      }
      expect(screen.getByTestId("codex-entity-name-input")).toBeEnabled();
      expect(screen.getByTestId("codex-entity-summary-input")).toBeEnabled();
      expect(screen.getByTestId("codex-bulk-approve-safe")).toBeEnabled();
      await act(async () =>
        screen.getByRole("button", { name: "保留" }).click(),
      );
      expect(decide).toHaveBeenCalledTimes(2);
      expect(decide).toHaveBeenLastCalledWith({
        proposalId: "proposal-1",
        status: "deferred",
      });
    },
  );

  it("別行の判断と根拠への移動は許し、全対象が判断中の間だけ一括を止める", async () => {
    publish([reviewProposal(), bindProposal()]);
    const onEvidenceClick = vi.fn();
    const decide = vi.mocked(decideCodexStructureProposal).mockClear();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    decide
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSecond = resolve;
          }),
      );
    render(<CodexEntityProposalReview onEvidenceClick={onEvidenceClick} />);
    const [first, second] = screen.getAllByRole("button", { name: "拒否" });
    const bulk = screen.getByTestId("codex-bulk-approve-safe");
    fireEvent.click(first);
    fireEvent.click(second);
    fireEvent.click(screen.getByTestId("codex-evidence-quote-anchor-1"));
    expect(onEvidenceClick).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(bulk).toBeDisabled();
    await act(async () => finishFirst());
    expect(first).toBeEnabled();
    expect(second).toBeDisabled();
    expect(bulk).toBeEnabled();
    await act(async () => finishSecond());
    expect(second).toBeEnabled();
    expect(bulk).toBeEnabled();
  });

  it("抽出が替わると同じ ID でも押せて、古い承認の終了では新しい判断を解除しない", async () => {
    publish([bindProposal()]);
    let finishOld!: () => void;
    let finishNew!: () => void;
    const readEntries = () =>
      new Promise<never[]>((resolve) => {
        finishOld = () => resolve([]);
      });
    const decide = vi.mocked(decideCodexStructureProposal).mockClear();
    render(<CodexEntityProposalReview readEntries={readEntries} />);
    const reject = screen.getByRole("button", { name: "拒否" });
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    expect(reject).toBeDisabled();
    act(() =>
      useCodexStructureExtractionStore.getState().setProjection({
        ...projection([bindProposal()]),
        runId: "run-2",
        catalog,
      }),
    );
    expect(reject).toBeEnabled();
    decide.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNew = resolve;
        }),
    );
    fireEvent.click(reject);
    await act(async () => finishOld());
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      proposalId: "bind-1",
      status: "rejected",
    });
    expect(reject).toBeDisabled();
    await act(async () => finishNew());
    expect(reject).toBeEnabled();
  });

  it("解析の後に本文か Codex が変わって承認できないときは、内部の文でなく直し方を知らせる（ほかの失敗は従来どおり）", async () => {
    publish([bindProposal({ status: "deferred" })]);
    toastMocks.error.mockClear();
    vi.mocked(decideCodexStructureProposal)
      .mockRejectedValueOnce(
        new Error(
          "NEX_READ_SET_STALE: input 'project:codex-catalog:p' expected 'sha256:a' but found 'sha256:b'",
        ),
      )
      .mockRejectedValueOnce(new Error("db down"));
    render(<CodexEntityProposalReview readEntries={async () => []} />);
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenLastCalledWith(
        "解析の後に本文か Codex が変わったため、保存できませんでした。もう一度「解析」してください。",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenLastCalledWith("db down"),
    );
  });

  it("まとめて承認が古さで失敗したときは、件数に直し方を添える", async () => {
    toastMocks.error.mockClear();
    vi.mocked(bulkApproveSafeCodexStructureProposals).mockResolvedValueOnce({
      approved: 0,
      approvedCreateNew: 0,
      approvedBindExisting: 0,
      failed: [
        {
          proposalId: "b1",
          error:
            "NEX_READ_SET_STALE: input 'project:scene:s1' expected 'v1@a' but found 'v2@b'",
        },
      ],
      excluded: [],
    });
    publish([bindProposal()]);
    render(<CodexEntityProposalReview readEntries={async () => []} />);
    fireEvent.click(screen.getByTestId("codex-bulk-approve-safe"));
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenCalledWith(
        "承認に失敗した提案が 1 件あります",
        {
          description:
            "解析の後に本文か Codex が変わったため、保存できませんでした。もう一度「解析」してください。",
        },
      ),
    );
  });
});
