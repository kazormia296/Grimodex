// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexEntityReviewProposal,
  type CodexStructureCatalogSnapshot,
  type CodexStructureExtractionReviewProjection,
} from "../codexStructureExtractionStore";
import {
  captureReapplyScope,
  useReapplyLedgerStore,
  workspaceKey,
} from "./reapplyLedgerStore";
import RememberRuleSection from "./RememberRuleSection";
import { ruleRow } from "./ruleRowFixture";

const ledgerKey = workspaceKey("project-1", "/ws");
const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  supersede: vi.fn(),
  reapply: vi.fn(),
  refresh: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  ledgerAdd: vi.fn(),
  ledgerRemove: vi.fn(),
  ledgerList: vi.fn(),
}));
vi.mock("./pendingReapply", () => ({
  listPendingReapply: mocks.ledgerList,
  addPendingReapply: mocks.ledgerAdd,
  removePendingReapply: mocks.ledgerRemove,
}));
vi.mock("../identityCorrectionApi", () => ({
  listIdentityCorrectionRules: mocks.list,
  createIdentityCorrectionRule: mocks.create,
  supersedeIdentityCorrectionRule: mocks.supersede,
  reapplyIdentityCorrectionRule: mocks.reapply,
}));
vi.mock("../codexStructureExtractionApi", () => ({
  refreshCodexStructureReviewAfterRuleReapply: mocks.refresh,
}));
vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, warning: mocks.toastWarning },
}));

const COUNTS = {
  bound: 2,
  unbound: 0,
  restored: 0,
  unchanged: 0,
  conflict: 0,
  sceneSplit: 0,
  stale: 0,
  authorEdited: 0,
  heldByAuthor: 0,
  approved: 1,
  relatedDecided: 0,
  entryUnavailable: 0,
  unsupported: 0,
};

function proposal(
  overrides: Partial<CodexEntityReviewProposal> = {},
): CodexEntityReviewProposal {
  return {
    proposalId: "p-1",
    revisionId: "rev-p1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "ミラ",
    proposal: bindExistingCodexEntityProposal(
      {
        narrativeEntityId: "ne-1",
        canonicalName: "ミラ",
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: {
          kind: "bind-existing",
          entityRef: "K0001",
          enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
        },
      },
      { proposalId: "p-1" },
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
    ...overrides,
  };
}

const CATALOG: CodexStructureCatalogSnapshot = {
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
    { ref: "T0001", sourceKey: "character", slug: "character", label: "人物" },
  ],
};

function renderSection(p = proposal(), catalog = CATALOG) {
  return render(
    <RememberRuleSection
      proposal={p}
      catalog={catalog}
      projectId="project-1"
    />,
  );
}

function publishProjection() {
  useCodexStructureExtractionStore.getState().setProjection({
    runId: "run-1",
    projectId: "project-1",
    workspacePath: "/ws",
    openRevision: 1,
    proposals: [],
  } as unknown as CodexStructureExtractionReviewProjection);
}

const learnButton = () => screen.findByTestId("codex-remember-rule-button");

describe("RememberRuleSection", () => {
  beforeEach(() => {
    resetCodexStructureExtractionStoreForTests();
    setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
    publishProjection();
    useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());
    mocks.list.mockReset().mockResolvedValue([]);
    mocks.create.mockReset().mockResolvedValue({ id: "new-rev-1" });
    mocks.supersede.mockReset().mockResolvedValue({ id: "new-rev-2" });
    mocks.reapply.mockReset().mockResolvedValue({ counts: COUNTS });
    mocks.refresh.mockReset().mockResolvedValue(undefined);
    mocks.toastError.mockReset();
    mocks.toastWarning.mockReset();
    mocks.ledgerAdd.mockReset().mockResolvedValue(undefined);
    mocks.ledgerRemove.mockReset().mockResolvedValue(undefined);
    mocks.ledgerList.mockReset().mockResolvedValue([]);
  });

  afterEach(() => setCurrentWorkspaceIdentity(null));

  it.each([null, { path: "/other", openRevision: 1 }])(
    "押した時に確認画面の作業場が開いていなければ書かない (%j)",
    async (workspace) => {
      renderSection();
      const button = await learnButton();
      setCurrentWorkspaceIdentity(workspace);
      await act(async () => fireEvent.click(button));
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
    },
  );

  it.each(["読み込み", "作成", "控え", "当て直し"] as const)(
    "%sの間に同じ作業場を開き直したら、続きを書かず、知らせずに一覧を更新する",
    async (step) => {
      const view = renderSection();
      const button = await learnButton();
      const change = () => {
        setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 2 });
        mocks.list.mockResolvedValue([ruleRow({ entry_id: "entry-thorn" })]);
      };
      if (step === "読み込み")
        mocks.list.mockImplementationOnce(async () => {
          change();
          return [];
        });
      if (step === "作成")
        mocks.create.mockImplementationOnce(async () => {
          change();
          return { id: "new-rev-1" };
        });
      if (step === "控え") mocks.ledgerAdd.mockImplementationOnce(change);
      if (step === "当て直し")
        mocks.reapply.mockImplementationOnce(async () => {
          change();
          return { counts: COUNTS };
        });
      await act(async () => fireEvent.click(button));
      if (step === "読み込み") expect(mocks.create).not.toHaveBeenCalled();
      if (step === "作成") {
        expect(useReapplyLedgerStore.getState().pending[ledgerKey]).toEqual([
          { id: "new-rev-1", kind: "learn" },
        ]);
        expect(mocks.ledgerAdd).not.toHaveBeenCalled();
      }
      if (step === "作成" || step === "控え")
        expect(mocks.reapply).not.toHaveBeenCalled();
      expect(mocks.ledgerRemove).not.toHaveBeenCalled();
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByTestId("codex-remember-rule-done")).toBeNull();
      expect(await learnButton()).toHaveTextContent("置き換えて覚える");
      expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
      if (step === "作成") {
        view.unmount();
        const store = useCodexStructureExtractionStore.getState();
        store.setProjection({ ...store.projection!, openRevision: 2 });
        renderSection();
        expect(screen.queryByRole("alert")).toBeNull();
        fireEvent.click(
          screen.getByRole("button", { name: "もう一度反映する" }),
        );
        await screen.findByTestId("codex-remember-rule-done");
        expect(mocks.reapply).toHaveBeenCalledExactlyOnceWith(
          "project-1",
          "new-rev-1",
        );
      }
    },
  );

  it.each(["作成", "置き換え"])(
    "%s中に解析を選び直したら、書いた版を控えて再試行できる",
    async (step) => {
      if (step === "置き換え")
        mocks.list.mockResolvedValue([ruleRow({ entry_id: "entry-thorn" })]);
      const view = renderSection();
      const button = await learnButton();
      const write = step === "作成" ? mocks.create : mocks.supersede;
      write.mockImplementationOnce(async () => {
        const store = useCodexStructureExtractionStore.getState();
        if (step === "作成") store.clearProjection();
        else store.setProjection({ ...store.projection!, runId: "other" });
        return { id: "written" };
      });
      await act(async () => fireEvent.click(button));
      expect(mocks.ledgerAdd).toHaveBeenCalledExactlyOnceWith(
        "project-1",
        "written",
        "learn",
      );
      expect(mocks.reapply).not.toHaveBeenCalled();
      expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
      if (step === "作成") {
        view.unmount();
        publishProjection();
        renderSection();
      }
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
      await screen.findByTestId("codex-remember-rule-done");
      expect(mocks.reapply).toHaveBeenCalledExactlyOnceWith(
        "project-1",
        "written",
      );
    },
  );

  async function deferWhilePending(kind: "learn" | "retire") {
    mocks.ledgerList.mockResolvedValue([{ id: "previous", kind }]);
    renderSection();
    const button = await learnButton();
    mocks.ledgerAdd.mockImplementationOnce(async () => {
      const store = useCodexStructureExtractionStore.getState();
      store.setProjection({ ...store.projection!, runId: "other" });
    });
    await act(async () => fireEvent.click(button));
    expect(mocks.reapply).not.toHaveBeenCalled();
    return () =>
      useReapplyLedgerStore
        .getState()
        .remove(captureReapplyScope("project-1")!, "previous");
  }

  it("失敗した版と見送った版が混ざっても失敗を知らせる", async () => {
    const removePrevious = await deferWhilePending("learn");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "覚えましたが、確認待ちへの反映に失敗しました",
    );
    await act(removePrevious);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByRole("button", { name: "もう一度反映する" }),
    ).toBeEnabled();
  });

  it("別の撤回の控えを消しても見送りを失敗として知らせない", async () => {
    const removePrevious = await deferWhilePending("retire");
    await act(removePrevious);
    expect(screen.queryByRole("alert")).toBeNull();
    mocks.reapply.mockRejectedValueOnce(new Error("down"));
    fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "覚えましたが、確認待ちへの反映に失敗しました",
    );
  });

  it("当て直し中に同じ作品の別の解析に替わったら、残した控えを失敗として知らせない", async () => {
    renderSection();
    const button = await learnButton();
    mocks.reapply.mockImplementationOnce(async () => {
      const store = useCodexStructureExtractionStore.getState();
      store.setProjection({ ...store.projection!, runId: "other" });
      throw new Error("down");
    });
    await act(async () => fireEvent.click(button));
    expect(useReapplyLedgerStore.getState().pending[ledgerKey]).toEqual([
      { id: "new-rev-1", kind: "learn" },
    ]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.refresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    await screen.findByTestId("codex-remember-rule-done");
    expect(useReapplyLedgerStore.getState().pending[ledgerKey]).toEqual([]);
  });

  it("控えの再試行も押した時の作業場が違えば当てず、控えを残す", async () => {
    const pending = [{ id: "learned", kind: "learn" }];
    mocks.ledgerList.mockResolvedValue(pending);
    renderSection();
    const retry = await screen.findByRole("button", {
      name: "もう一度反映する",
    });
    setCurrentWorkspaceIdentity({ path: "/other", openRevision: 1 });
    await act(async () => fireEvent.click(retry));
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(useReapplyLedgerStore.getState().pending[ledgerKey]).toEqual(
      pending,
    );
  });

  it("表記が名前にも別名にも無い提案には、確認した文言で区画を出す", async () => {
    renderSection();
    const button = await learnButton();
    expect(button).toHaveTextContent("覚える");
    const offer = screen.getByTestId("codex-remember-rule-offer");
    expect(offer).toHaveTextContent("次からも覚える");
    expect(offer).toHaveTextContent(
      "次の解析から「ミラ」を「ミラ・ホーク」に結びます（作品全体）。Codex は書き換えません。",
    );
  });

  it("名前と同じ表記・拒否した提案・場面ごとの規則がある表記・同じ規則を覚えている表記には出さない", async () => {
    const same = renderSection(proposal({ displayTitle: "ミラ・ホーク" }));
    await waitFor(() => expect(mocks.list).not.toHaveBeenCalled());
    expect(same.container).toBeEmptyDOMElement();
    same.unmount();

    const rejected = renderSection(proposal({ status: "rejected" }));
    expect(rejected.container).toBeEmptyDOMElement();
    rejected.unmount();

    mocks.list.mockResolvedValue([
      ruleRow({
        scope_kind: "exact",
        scope_scene_id: "scene-9",
        entry_id: "entry-thorn",
      }),
    ]);
    const sceneRule = renderSection();
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(sceneRule.container).toBeEmptyDOMElement();
    sceneRule.unmount();

    mocks.list
      .mockReset()
      .mockResolvedValue([ruleRow({ entry_id: "entry-hawk" })]);
    const learned = renderSection();
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(learned.container).toBeEmptyDOMElement();
  });

  it("［覚える］で作品全体の規則を作り、当て直して、結果を理由ごとに出す（確認画面は読み直す）", async () => {
    publishProjection();
    renderSection();
    fireEvent.click(await learnButton());
    expect(
      await screen.findByTestId("codex-remember-rule-done"),
    ).toHaveTextContent("覚えました。確認待ち 2 件の結び先を直しました。");
    expect(mocks.create).toHaveBeenCalledWith("project-1", {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: "ミラ",
      entryId: "entry-hawk",
    });
    expect(mocks.supersede).not.toHaveBeenCalled();
    expect(mocks.reapply).toHaveBeenCalledWith("project-1", "new-rev-1");
    expect(
      screen.getByTestId("codex-remember-rule-not-fixed-approved"),
    ).toHaveTextContent("1");
    // 開いたままの確認画面は閉じずに読み直し、捨てない。
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(
      useCodexStructureExtractionStore.getState().projection,
    ).not.toBeNull();
    expect(useReapplyLedgerStore.getState().pending[ledgerKey]).toEqual([]);
    expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
  });

  it("覚えた後、区画（同じ規則を覚えている）が消えても、結果は残る", async () => {
    // 作成が済んだ後の読み取りは、作った規則を返す。
    mocks.create.mockImplementation(async () => {
      mocks.list.mockResolvedValue([
        ruleRow({ id: "new-rev-1", entry_id: "entry-hawk" }),
      ]);
      return { id: "new-rev-1" };
    });
    renderSection();
    fireEvent.click(await learnButton());
    await screen.findByTestId("codex-remember-rule-done");
    await waitFor(() =>
      expect(
        screen.queryByTestId("codex-remember-rule-offer"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("codex-remember-rule-done")).toBeInTheDocument();
  });

  it("実行中は「確認待ちの結び先を直しています」を出して押せず、二重に押しても規則は 1 つだけ作る", async () => {
    let finish: (value: { counts: typeof COUNTS }) => void = () => {};
    mocks.reapply.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderSection();
    const button = await learnButton();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(
      await screen.findByTestId("codex-remember-rule-busy"),
    ).toHaveTextContent("確認待ちの結び先を直しています");
    expect(screen.getByTestId("codex-remember-rule-button")).toBeDisabled();
    finish({ counts: COUNTS });
    await screen.findByTestId("codex-remember-rule-done");
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("別の項目で作品全体に覚えている時は、文言を変え、置き換える（前の版を引き継ぐ）", async () => {
    mocks.list.mockResolvedValue([
      ruleRow({ id: "rev-9", entry_id: "entry-thorn" }),
    ]);
    renderSection();
    const button = await learnButton();
    expect(button).toHaveTextContent("置き換えて覚える");
    expect(screen.getByTestId("codex-remember-rule-offer")).toHaveTextContent(
      "「ミラ」は「ミラ・ソーン」と覚えています。",
    );
    fireEvent.click(button);
    await screen.findByTestId("codex-remember-rule-done");
    expect(mocks.supersede).toHaveBeenCalledWith("project-1", "rev-9", {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: "ミラ",
      entryId: "entry-hawk",
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reapply).toHaveBeenCalledWith("project-1", "new-rev-2");
  });

  it("押した時に規則が表示中と変わっていたら、何も書かずに区画を更新する（［覚える］で黙って置き換えない）", async () => {
    renderSection();
    const button = await learnButton();
    mocks.list.mockResolvedValue([
      ruleRow({ id: "rev-9", entry_id: "entry-thorn" }),
    ]);
    fireEvent.click(button);
    await waitFor(() =>
      expect(
        screen.getByTestId("codex-remember-rule-button"),
      ).toHaveTextContent("置き換えて覚える"),
    );
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.supersede).not.toHaveBeenCalled();
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
  });

  it("規則を書けなければ知らせ、実行中の印を下ろす（何も控えない）", async () => {
    mocks.create.mockRejectedValue(new Error("down"));
    renderSection();
    fireEvent.click(await learnButton());
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
    expect(useReapplyLedgerStore.getState().pending[ledgerKey] ?? []).toEqual(
      [],
    );
  });

  it.each([true, false])(
    "負の規則との競合を読み直しで検出できたか (%s) によらず撤回を案内する",
    async (visible) => {
      renderSection();
      const button = await learnButton();
      if (visible) {
        mocks.list.mockResolvedValue([
          ruleRow({ kind: "cannot-link-surface", entry_id: "entry-hawk" }),
        ]);
      } else {
        mocks.create.mockRejectedValueOnce(
          new Error("IDENTITY_CORRECTION_SURFACE_LINK_CONFLICT"),
        );
      }
      fireEvent.click(button);
      await waitFor(() =>
        expect(mocks.toastError).toHaveBeenCalledWith(
          "この表記をこの項目に結ばない規則があります。先に項目の［追跡］で撤回してください。",
        ),
      );
      expect(mocks.create).toHaveBeenCalledTimes(visible ? 0 : 1);
      expect(mocks.reapply).not.toHaveBeenCalled();
    },
  );

  it("当て直しに失敗したら「覚えましたが、確認待ちへの反映に失敗しました」と［もう一度反映する］を出し、押すと当て直す（控えは種類つきで作品設定に書き、成功したら消す）", async () => {
    mocks.reapply.mockRejectedValueOnce(new Error("timeout"));
    renderSection();
    fireEvent.click(await learnButton());
    const failed = await screen.findByTestId("codex-remember-rule-failed");
    expect(failed).toHaveTextContent(
      "覚えましたが、確認待ちへの反映に失敗しました",
    );
    expect(mocks.ledgerAdd).toHaveBeenCalledWith(
      "project-1",
      "new-rev-1",
      "learn",
    );
    expect(mocks.ledgerRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    expect(
      await screen.findByTestId("codex-remember-rule-done"),
    ).toHaveTextContent("覚えました。確認待ち 2 件の結び先を直しました。");
    expect(mocks.reapply).toHaveBeenCalledTimes(2);
    expect(mocks.reapply).toHaveBeenLastCalledWith("project-1", "new-rev-1");
    expect(mocks.ledgerRemove).toHaveBeenCalledWith("project-1", "new-rev-1");
    expect(
      screen.queryByTestId("codex-remember-rule-failed"),
    ).not.toBeInTheDocument();
  });

  it("アプリを閉じて開き直しても（控えを作品設定から読み直すと）、区画を出さない提案にも失敗の知らせを出し、押すと当て直して控えを消す", async () => {
    mocks.ledgerList.mockResolvedValue([
      { id: "learned-9", kind: "learn" },
      { id: "retired-9", kind: "retire" },
    ]);
    renderSection(proposal({ displayTitle: "ミラ・ホーク" }));
    expect(
      await screen.findByTestId("codex-remember-rule-failed"),
    ).toHaveTextContent("覚えましたが、確認待ちへの反映に失敗しました");
    fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    expect(
      await screen.findByTestId("codex-remember-rule-done"),
    ).toHaveTextContent("覚えました。");
    // 撤回の控えは、この区画では当て直さない。
    expect(mocks.reapply).toHaveBeenCalledTimes(1);
    expect(mocks.reapply).toHaveBeenCalledWith("project-1", "learned-9");
    expect(mocks.ledgerRemove).toHaveBeenCalledWith("project-1", "learned-9");
  });

  it("撤回の失敗の控えは、この区画には出さない", async () => {
    useReapplyLedgerStore.setState({
      pending: { [ledgerKey]: [{ id: "retired-1", kind: "retire" }] },
    });
    const view = renderSection(proposal({ displayTitle: "ミラ・ホーク" }));
    expect(view.container).toBeEmptyDOMElement();
  });

  it("確認画面の読み直しだけが失敗しても、当て直しの件数は出し、古い画面は捨てる", async () => {
    publishProjection();
    mocks.refresh.mockRejectedValue(new Error("native"));
    renderSection();
    fireEvent.click(await learnButton());
    expect(
      await screen.findByTestId("codex-remember-rule-done"),
    ).toHaveTextContent("覚えました。確認待ち 2 件の結び先を直しました。");
    expect(useCodexStructureExtractionStore.getState().projection).toBeNull();
    expect(
      screen.queryByTestId("codex-remember-rule-failed"),
    ).not.toBeInTheDocument();
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      "覚えました。ただし、確認画面の読み直しに失敗しました。",
    );
  });
});
