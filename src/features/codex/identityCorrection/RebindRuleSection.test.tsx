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
  type CodexStructureExtractionReviewProjection,
  type CodexEntityReviewProposal,
  type CodexReviewEvidenceQuote,
  type CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import { useReapplyLedgerStore, workspaceKey } from "./reapplyLedgerStore";
import RebindRuleSection from "./RebindRuleSection";
import { ruleRow } from "./ruleRowFixture";

const ledgerKey = workspaceKey("project-1", "/ws");
const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  supersede: vi.fn(),
  reapply: vi.fn(),
  refresh: vi.fn(),
  rebind: vi.fn(),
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
  rebindCodexStructureProposal: mocks.rebind,
}));
vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, warning: mocks.toastWarning },
}));

const COUNTS = {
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
};

function quote(sceneId: string, title: string): CodexReviewEvidenceQuote {
  return {
    anchorId: `a-${sceneId}`,
    quote: "ミラは来た（架空）",
    documentRef: `D-${sceneId}`,
    sceneId,
    sceneTitle: title,
    method: "exact",
  };
}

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
    evidence: [quote("scene-1", "第1章"), quote("scene-2", "第2章")],
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "bind-existing",
      typeStatus: "resolved",
      evidenceMethods: ["exact"],
      hasExistingCandidates: true,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
    learnedRuleBound: true,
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

const ANY_RULE = ruleRow({ id: "rev-any", entry_id: "entry-hawk" });

function renderSection(p = proposal()) {
  return render(
    <RebindRuleSection proposal={p} catalog={CATALOG} projectId="project-1" />,
  );
}

async function openForm() {
  fireEvent.click(await screen.findByTestId("codex-rebind-rule-open"));
  await screen.findByTestId("codex-rebind-rule-form");
}

describe("RebindRuleSection", () => {
  beforeEach(() => {
    resetCodexStructureExtractionStoreForTests();
    setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
    useCodexStructureExtractionStore.getState().setProjection({
      projectId: "project-1",
      runId: "run-1",
      workspacePath: "/ws",
      openRevision: 1,
      proposals: [],
    } as unknown as CodexStructureExtractionReviewProjection);
    useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());
    mocks.list.mockReset().mockResolvedValue([ANY_RULE]);
    mocks.create.mockReset().mockResolvedValue({ id: "new-rev-1" });
    mocks.supersede.mockReset().mockResolvedValue({ id: "new-rev-2" });
    mocks.reapply.mockReset().mockResolvedValue({ counts: COUNTS });
    mocks.refresh.mockReset().mockResolvedValue(undefined);
    mocks.rebind.mockReset().mockResolvedValue(undefined);
    mocks.toastError.mockReset();
    mocks.toastWarning.mockReset();
    mocks.ledgerAdd.mockReset().mockResolvedValue(undefined);
    mocks.ledgerRemove.mockReset().mockResolvedValue(undefined);
    mocks.ledgerList.mockReset().mockResolvedValue([]);
  });

  afterEach(() => setCurrentWorkspaceIdentity(null));

  it.each(["whole", "scene"])(
    "%s：規則を読む間に解析が替わったら、書かずに選択肢を読み直す",
    async (mode) => {
      renderSection();
      await openForm();
      fireEvent.click(
        await screen.findByTestId(`codex-rebind-rule-mode-${mode}`),
      );
      mocks.list
        .mockImplementationOnce(async () => {
          const store = useCodexStructureExtractionStore.getState();
          store.setProjection({ ...store.projection!, runId: "other" });
          return [ANY_RULE];
        })
        .mockResolvedValue([]);
      await act(async () =>
        fireEvent.click(screen.getByTestId("codex-rebind-rule-submit")),
      );
      expect(mocks.supersede).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.list).toHaveBeenCalledTimes(3);
      expect(screen.queryByTestId("codex-rebind-rule-mode-whole")).toBeNull();
      expect(screen.getByTestId("codex-rebind-rule-submit")).toBeEnabled();
    },
  );

  it("規則の読み込み中に作品が替わったら、新しい作品の規則を表示する", async () => {
    const view = renderSection();
    await openForm();
    fireEvent.click(await screen.findByTestId("codex-rebind-rule-mode-whole"));
    mocks.list
      .mockImplementationOnce(async () => {
        const store = useCodexStructureExtractionStore.getState();
        store.setProjection({ ...store.projection!, projectId: "project-2" });
        view.rerender(
          <RebindRuleSection
            proposal={proposal()}
            catalog={CATALOG}
            projectId="project-2"
          />,
        );
        return [ANY_RULE];
      })
      .mockImplementation(async (id) => (id === "project-2" ? [] : [ANY_RULE]));
    await act(async () =>
      fireEvent.click(screen.getByTestId("codex-rebind-rule-submit")),
    );
    expect(mocks.supersede).not.toHaveBeenCalled();
    expect(mocks.list).toHaveBeenLastCalledWith("project-2");
    expect(screen.queryByTestId("codex-rebind-rule-mode-whole")).toBeNull();
  });

  it.each(["置き換え", "控え", "失敗"])(
    "%sの応答前に作業場が替わったら続きを書かず、知らせずにフォームを保つ",
    async (step) => {
      renderSection();
      await openForm();
      fireEvent.click(
        await screen.findByTestId("codex-rebind-rule-mode-whole"),
      );
      const change = () =>
        setCurrentWorkspaceIdentity({ path: "/other", openRevision: 1 });
      if (step === "控え") mocks.ledgerAdd.mockImplementationOnce(change);
      else
        mocks.supersede.mockImplementationOnce(async () => {
          change();
          if (step === "失敗") throw new Error("down");
          return { id: "new-rev-2" };
        });
      await act(async () =>
        fireEvent.click(screen.getByTestId("codex-rebind-rule-submit")),
      );
      if (step !== "控え") expect(mocks.ledgerAdd).not.toHaveBeenCalled();
      expect(useReapplyLedgerStore.getState().pending[ledgerKey] ?? []).toEqual(
        step === "失敗" ? [] : [{ id: "new-rev-2", kind: "learn" }],
      );
      expect(mocks.reapply).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(screen.getByTestId("codex-rebind-rule-submit")).toBeEnabled();
      expect(mocks.list).toHaveBeenCalledTimes(3);
    },
  );

  it("場面の例外を作る間に確認画面を閉じたら、当て直さずに控える", async () => {
    renderSection(proposal({ evidence: [quote("scene-1", "第1章")] }));
    await openForm();
    fireEvent.click(await screen.findByTestId("codex-rebind-rule-mode-scene"));
    mocks.create.mockImplementationOnce(async () => {
      useCodexStructureExtractionStore.getState().clearProjection();
      return { id: "scene-rule" };
    });
    await act(async () =>
      fireEvent.click(screen.getByTestId("codex-rebind-rule-submit")),
    );
    expect(mocks.ledgerAdd).toHaveBeenCalledExactlyOnceWith(
      "project-1",
      "scene-rule",
      "learn",
    );
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
  });

  it("規則で結んだ提案に、［規則で結んだ］と今の結び先と［結び先を選び直す］を出す", async () => {
    renderSection();
    expect(
      await screen.findByTestId("codex-rebind-rule-badge"),
    ).toHaveTextContent("規則で結んだ");
    expect(screen.getByTestId("codex-rebind-rule-target")).toHaveTextContent(
      "結び先 ミラ・ホーク",
    );
    expect(screen.getByTestId("codex-rebind-rule-open")).toHaveTextContent(
      "結び先を選び直す",
    );
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("規則で結んでいない提案には何も出さない", () => {
    const view = renderSection(proposal({ learnedRuleBound: false }));
    expect(view.container).toBeEmptyDOMElement();
  });

  it("開くと新しい結び先（今の結び先を除く）と 3 択を出し、初期値は「この提案だけ」で戻る旨を添える", async () => {
    renderSection();
    await openForm();
    const select = screen.getByTestId("codex-rebind-rule-select");
    expect(
      [...select.querySelectorAll("option")].map((o) => o.textContent),
    ).toEqual(["ミラ・ソーン"]);
    expect(screen.getByTestId("codex-rebind-rule-mode-proposal")).toBeChecked();
    expect(
      screen.getByText("次の解析では、規則の結び先に戻ります。"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByTestId("codex-rebind-rule-mode-whole"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByTestId("codex-rebind-rule-mode-scene"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("覚えた規則も直す（作品全体）"),
    ).toBeInTheDocument();
    expect(screen.getByText("この場面だけ例外にする")).toBeInTheDocument();
    expect(
      [
        ...screen
          .getByTestId("codex-rebind-rule-scene-select")
          .querySelectorAll("option"),
      ].map((o) => o.textContent),
    ).toEqual(["第1章", "第2章"]);
  });

  it("この提案だけ：規則を書かず、結び先を選び直す API だけを呼ぶ", async () => {
    renderSection();
    await openForm();
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() =>
      expect(mocks.rebind).toHaveBeenCalledWith({
        proposalId: "p-1",
        entityRef: "K0002",
      }),
    );
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.supersede).not.toHaveBeenCalled();
    expect(mocks.reapply).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        screen.queryByTestId("codex-rebind-rule-form"),
      ).not.toBeInTheDocument(),
    );
  });

  it("この提案だけの保存に失敗したら、既存の失敗の知らせを出し、フォームは開いたまま", async () => {
    mocks.rebind.mockRejectedValue(new Error("save failed"));
    renderSection();
    await openForm();
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("codex-rebind-rule-form")).toBeInTheDocument();
  });

  it("この提案だけの保存が書かれなかったら（false）、知らせず、フォームは開いたまま", async () => {
    mocks.rebind.mockResolvedValue(false);
    renderSection();
    await openForm();
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() => expect(mocks.rebind).toHaveBeenCalledTimes(1));
    // 保存中の表示が解けるまで待ってから、フォームが残っていることを見る。
    await waitFor(() =>
      expect(screen.getByTestId("codex-rebind-rule-submit")).toBeEnabled(),
    );
    expect(screen.getByTestId("codex-rebind-rule-form")).toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "選び直して覚える際、負の規則との競合を読み直しで検出できたか (%s) によらず撤回を案内する",
    async (visible) => {
      renderSection();
      await openForm();
      fireEvent.click(screen.getByTestId("codex-rebind-rule-mode-whole"));
      if (visible) {
        mocks.list.mockResolvedValue([
          ANY_RULE,
          ruleRow({ kind: "cannot-link-surface", entry_id: "entry-thorn" }),
        ]);
      } else {
        mocks.supersede.mockRejectedValueOnce(
          new Error("IDENTITY_CORRECTION_SURFACE_LINK_CONFLICT"),
        );
      }
      fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
      await waitFor(() =>
        expect(mocks.toastError).toHaveBeenCalledWith(
          "この表記をこの項目に結ばない規則があります。先に項目の［追跡］で撤回してください。",
        ),
      );
      expect(mocks.supersede).toHaveBeenCalledTimes(visible ? 0 : 1);
      expect(mocks.reapply).not.toHaveBeenCalled();
    },
  );

  it("覚えた規則も直す：作品全体の規則を新しい結び先へ置き換え、当て直して確認画面を読み直し、結果を出す", async () => {
    renderSection();
    await openForm();
    fireEvent.click(await screen.findByTestId("codex-rebind-rule-mode-whole"));
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() =>
      expect(mocks.supersede).toHaveBeenCalledWith("project-1", "rev-any", {
        kind: "must-link-surface",
        scopeKind: "any",
        surfaceText: "ミラ",
        entryId: "entry-thorn",
      }),
    );
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.rebind).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.reapply).toHaveBeenCalledWith("project-1", "new-rev-2"),
    );
    expect(mocks.ledgerAdd).toHaveBeenCalledWith(
      "project-1",
      "new-rev-2",
      "learn",
    );
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByTestId("codex-rebind-rule-done"),
    ).toHaveTextContent("覚えました。確認待ち 1 件の結び先を直しました。");
  });

  it("この場面だけ例外（複数の場面に出る提案）：例外の規則だけ作り、当て直さず、次の解析からの旨を出す", async () => {
    renderSection();
    await openForm();
    fireEvent.change(
      await screen.findByTestId("codex-rebind-rule-scene-select"),
      {
        target: { value: "scene-2" },
      },
    );
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith("project-1", {
        kind: "must-link-surface",
        scopeKind: "exact",
        scopeSceneId: "scene-2",
        surfaceText: "ミラ",
        entryId: "entry-thorn",
      }),
    );
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(mocks.ledgerAdd).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(
      await screen.findByTestId("codex-rebind-rule-next"),
    ).toHaveTextContent(
      "次の解析から、この場面だけ「ミラ・ソーン」に結びます（今の確認待ちは変わりません）。",
    );
    expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
  });

  it("この場面だけ例外（根拠の場面が 1 つの提案）：すぐ当て直して結び直す。同じ場面の例外があれば置き換える", async () => {
    mocks.list.mockResolvedValue([
      ANY_RULE,
      ruleRow({
        id: "rev-scene",
        scope_kind: "exact",
        scope_scene_id: "scene-1",
        entry_id: "entry-hawk",
      }),
    ]);
    renderSection(proposal({ evidence: [quote("scene-1", "第1章")] }));
    await openForm();
    fireEvent.click(await screen.findByTestId("codex-rebind-rule-mode-scene"));
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() =>
      expect(mocks.supersede).toHaveBeenCalledWith("project-1", "rev-scene", {
        kind: "must-link-surface",
        scopeKind: "exact",
        scopeSceneId: "scene-1",
        surfaceText: "ミラ",
        entryId: "entry-thorn",
      }),
    );
    await waitFor(() =>
      expect(mocks.reapply).toHaveBeenCalledWith("project-1", "new-rev-2"),
    );
    expect(
      await screen.findByTestId("codex-rebind-rule-done"),
    ).toBeInTheDocument();
  });

  it("作品全体の規則が無い・場面ごとの規則がある時は、覚えた規則を直す選択を出さない", async () => {
    mocks.list.mockResolvedValue([
      ANY_RULE,
      ruleRow({
        id: "rev-scene",
        scope_kind: "exact",
        scope_scene_id: "scene-9",
        entry_id: "entry-hawk",
      }),
    ]);
    renderSection();
    await openForm();
    await screen.findByTestId("codex-rebind-rule-mode-scene");
    expect(
      screen.queryByTestId("codex-rebind-rule-mode-whole"),
    ).not.toBeInTheDocument();
  });

  it("押した時に規則が変わっていたら、何も書かずに選べる形を更新する", async () => {
    renderSection();
    await openForm();
    fireEvent.click(await screen.findByTestId("codex-rebind-rule-mode-whole"));
    // 開いてから、作品全体の規則が別の画面で撤回された。
    mocks.list.mockResolvedValue([]);
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.queryByTestId("codex-rebind-rule-mode-whole"),
      ).not.toBeInTheDocument(),
    );
    expect(mocks.supersede).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false);
  });

  it("場面の例外：開いた時と押した時で「作る」が「置き換える」に変わっていたら、何も書かずに形を更新し、次に押した時に置き換える", async () => {
    renderSection();
    await openForm();
    fireEvent.change(
      await screen.findByTestId("codex-rebind-rule-scene-select"),
      { target: { value: "scene-2" } },
    );
    // 開いてから、同じ場面に例外が別の画面で作られた（表示中は「作る」だった）。
    mocks.list.mockResolvedValue([
      ANY_RULE,
      ruleRow({
        id: "rev-scene-2",
        scope_kind: "exact",
        scope_scene_id: "scene-2",
        entry_id: "entry-hawk",
      }),
    ]);
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(useReapplyLedgerStore.getState().busy[ledgerKey]).toBe(false),
    );
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.supersede).not.toHaveBeenCalled();
    // 形を更新した後の押下は、見えている形（置き換える）で書く。
    await waitFor(() =>
      expect(screen.getByTestId("codex-rebind-rule-submit")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() =>
      expect(mocks.supersede).toHaveBeenCalledWith("project-1", "rev-scene-2", {
        kind: "must-link-surface",
        scopeKind: "exact",
        scopeSceneId: "scene-2",
        surfaceText: "ミラ",
        entryId: "entry-thorn",
      }),
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("この提案だけの保存中は、押し直しても選び直しを重ねて呼ばない", async () => {
    let finish: () => void = () => undefined;
    mocks.rebind.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    renderSection();
    await openForm();
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    await waitFor(() => expect(mocks.rebind).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("codex-rebind-rule-submit")).toBeDisabled();
    expect(screen.getByTestId("codex-rebind-rule-select")).toBeDisabled();
    fireEvent.click(screen.getByTestId("codex-rebind-rule-submit"));
    expect(mocks.rebind).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() =>
      expect(
        screen.queryByTestId("codex-rebind-rule-form"),
      ).not.toBeInTheDocument(),
    );
    expect(mocks.rebind).toHaveBeenCalledTimes(1);
  });

  it("実行中は二重に押せず、［やめる］でフォームを閉じられる", async () => {
    renderSection();
    await openForm();
    useReapplyLedgerStore.getState().setBusy(ledgerKey, true);
    expect(
      await screen.findByTestId("codex-rebind-rule-submit"),
    ).toBeDisabled();
    expect(screen.getByTestId("codex-rebind-rule-busy")).toBeInTheDocument();
    useReapplyLedgerStore.getState().setBusy(ledgerKey, false);
    await waitFor(() =>
      expect(screen.getByTestId("codex-rebind-rule-cancel")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("codex-rebind-rule-cancel"));
    expect(
      screen.queryByTestId("codex-rebind-rule-form"),
    ).not.toBeInTheDocument();
  });
});
