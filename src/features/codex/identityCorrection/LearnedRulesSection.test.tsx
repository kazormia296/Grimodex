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
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexStructureExtractionReviewProjection,
} from "../codexStructureExtractionStore";
import { ruleRow } from "./ruleRowFixture";
import LearnedRulesSection from "./LearnedRulesSection";
import { useReapplyLedgerStore, workspaceKey } from "./reapplyLedgerStore";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  retire: vi.fn(),
  reapply: vi.fn(),
  toastError: vi.fn(),
  /** 作品設定に置く控え（pendingReapply）の代わり。 */
  stored: [] as { id: string; kind: string }[],
  ledgerList: vi.fn(),
  ledgerAdd: vi.fn(),
  ledgerRemove: vi.fn(),
}));
vi.mock("./pendingReapply", () => ({
  listPendingReapply: mocks.ledgerList,
  addPendingReapply: mocks.ledgerAdd,
  removePendingReapply: mocks.ledgerRemove,
}));
vi.mock("../identityCorrectionApi", () => ({
  listIdentityCorrectionRules: mocks.list,
  retireIdentityCorrectionRule: mocks.retire,
  reapplyIdentityCorrectionRule: mocks.reapply,
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

const COUNTS = {
  bound: 0,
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

function publishProjection() {
  useCodexStructureExtractionStore.getState().setProjection({
    runId: "run-1",
    projectId: "project-1",
    workspacePath: "/ws",
    openRevision: 1,
    proposals: [],
  } as unknown as CodexStructureExtractionReviewProjection);
}

async function openConfirm() {
  render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
  const row = await screen.findByTestId("codex-learned-rule-rev-1");
  fireEvent.click(within(row).getByRole("button", { name: "撤回" }));
  return screen.findByTestId("codex-learned-rules-confirm");
}

describe("LearnedRulesSection", () => {
  beforeEach(() => {
    setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
    resetCodexStructureExtractionStoreForTests();
    useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());
    useTreeStore.setState({
      scenes: [{ id: "scene-3", title: "第3章", sortOrder: "a" }],
      hydratedProjectId: "project-1",
    });
    mocks.stored.length = 0;
    mocks.ledgerList
      .mockReset()
      .mockImplementation(async () => [...mocks.stored]);
    mocks.ledgerAdd
      .mockReset()
      .mockImplementation(async (_p, id: string, kind: string) => {
        if (!mocks.stored.some((entry) => entry.id === id)) {
          mocks.stored.push({ id, kind });
        }
      });
    mocks.ledgerRemove
      .mockReset()
      .mockImplementation(async (_p, id: string) => {
        const at = mocks.stored.findIndex((entry) => entry.id === id);
        if (at >= 0) mocks.stored.splice(at, 1);
      });
    mocks.list.mockReset().mockResolvedValue([
      ruleRow(),
      ruleRow({
        id: "rev-2",
        rule_id: "rule-2",
        surface_text: "彼女",
        scope_kind: "exact",
        scope_scene_id: "scene-3",
      }),
      ruleRow({ id: "rev-3", rule_id: "rule-3", entry_id: "entry-2" }),
    ]);
    mocks.retire.mockReset().mockResolvedValue({ id: "retired-rev-1" });
    mocks.reapply.mockReset().mockResolvedValue({ counts: COUNTS });
    mocks.toastError.mockReset();
  });

  afterEach(() => setCurrentWorkspaceIdentity(null));

  async function switchBeforeRetireResponse() {
    setCurrentWorkspaceIdentity({ path: "/a", openRevision: 1 });
    const dialog = await openConfirm();
    mocks.retire.mockImplementationOnce(async () => {
      setCurrentWorkspaceIdentity({ path: "/b", openRevision: 1 });
      return { id: "rev-a" };
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    });
    expect(mocks.ledgerAdd).not.toHaveBeenCalled();
    expect(mocks.reapply).not.toHaveBeenCalled();
  }

  async function leaveRetryInB() {
    await switchBeforeRetireResponse();
    mocks.retire.mockResolvedValueOnce({ id: "rev-b" });
    mocks.reapply.mockRejectedValueOnce(new Error("busy"));
    const row = screen.getByTestId("codex-learned-rule-rev-2");
    fireEvent.click(within(row).getByRole("button", { name: "撤回" }));
    const dialog = await screen.findByTestId("codex-learned-rules-confirm");
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    await screen.findByTestId("codex-learned-rules-failed");
    expect(mocks.reapply).toHaveBeenCalledExactlyOnceWith("project-1", "rev-b");
    mocks.reapply.mockClear();
  }

  it("撤回の応答前に A から B に替わると B に再試行を出さない", async () => {
    await switchBeforeRetireResponse();
    expect(
      screen.queryByRole("button", { name: "もう一度反映する" }),
    ).toBeNull();
    expect(
      useReapplyLedgerStore.getState().pending[workspaceKey("project-1", "/b")],
    ).toEqual([]);
  });

  it("B で別の撤回を再試行すると B の版だけを当て直す", async () => {
    await leaveRetryInB();
    fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    await screen.findByTestId("codex-learned-rules-done");
    expect(mocks.reapply.mock.calls).toEqual([["project-1", "rev-b"]]);
    expect(
      screen.queryByRole("button", { name: "もう一度反映する" }),
    ).toBeNull();
  });

  it("A を開き直して再試行すると A の版だけを当て直して控えを消す", async () => {
    await leaveRetryInB();
    act(() => setCurrentWorkspaceIdentity({ path: "/a", openRevision: 2 }));
    fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    await screen.findByTestId("codex-learned-rules-done");
    expect(mocks.reapply.mock.calls).toEqual([["project-1", "rev-a"]]);
    const { pending } = useReapplyLedgerStore.getState();
    expect(pending[workspaceKey("project-1", "/a")]).toEqual([]);
    expect(pending[workspaceKey("project-1", "/b")]).toEqual([
      { id: "rev-b", kind: "retire" },
    ]);
    expect(
      screen.queryByRole("button", { name: "もう一度反映する" }),
    ).toBeNull();
  });

  it("B に保存済みの控えを A とは別に一度だけ読む", async () => {
    mocks.ledgerList
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "stored-b", kind: "retire" }]);
    await switchBeforeRetireResponse();
    expect(mocks.ledgerList.mock.calls).toEqual([["project-1"], ["project-1"]]);
    fireEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    await screen.findByTestId("codex-learned-rules-done");
    expect(mocks.reapply.mock.calls).toEqual([["project-1", "stored-b"]]);
  });

  it.each(["撤回", "撤回失敗", "控え", "当て直し"])(
    "%sの応答前に作業場が替わったら、次の書き込みをせず確認画面を保つ",
    async (step) => {
      const oldKey = workspaceKey("project-1", "/old");
      setCurrentWorkspaceIdentity({ path: "/old", openRevision: 1 });
      const dialog = await openConfirm();
      const change = () => {
        // 切り替え先の作品設定には、元の作業場で保存した控えは無い。
        mocks.ledgerList.mockResolvedValueOnce([]);
        setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
        publishProjection();
      };
      if (step === "控え") mocks.ledgerAdd.mockImplementationOnce(change);
      else if (step === "当て直し")
        mocks.reapply.mockImplementationOnce(async () => {
          change();
          return { counts: COUNTS };
        });
      else
        mocks.retire.mockImplementationOnce(async () => {
          change();
          if (step === "撤回失敗") throw new Error("down");
          return { id: "retired-rev-1" };
        });
      await act(async () => {
        fireEvent.click(
          within(dialog).getByRole("button", { name: "撤回する" }),
        );
      });
      expect(useReapplyLedgerStore.getState().busy[oldKey]).toBe(false);
      expect(mocks.retire).toHaveBeenCalledExactlyOnceWith(
        "project-1",
        "rev-1",
      );
      if (step.startsWith("撤回"))
        expect(mocks.ledgerAdd).not.toHaveBeenCalled();
      if (step !== "当て直し") expect(mocks.reapply).not.toHaveBeenCalled();
      expect(mocks.ledgerRemove).not.toHaveBeenCalled();
      expect(
        useCodexStructureExtractionStore.getState().projection,
      ).not.toBeNull();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(screen.queryByTestId("codex-learned-rules-done")).toBeNull();
      if (step !== "撤回失敗") {
        expect(useReapplyLedgerStore.getState().pending[oldKey]).toEqual([
          { id: "retired-rev-1", kind: "retire" },
        ]);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByTestId("codex-learned-rules-failed")).toBeNull();
        expect(screen.queryByText(/確認待ちへの反映に失敗しました/)).toBeNull();
        expect(
          screen.queryByRole("button", { name: "もう一度反映する" }),
        ).toBeNull();
        act(() =>
          setCurrentWorkspaceIdentity({ path: "/old", openRevision: 2 }),
        );
        expect(screen.queryByRole("alert")).toBeNull();
        expect(
          screen.getByRole("button", { name: "もう一度反映する" }),
        ).toBeEnabled();
      }
    },
  );

  it("作業場が無い時は控えを読まず撤回もしない", async () => {
    setCurrentWorkspaceIdentity(null);
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    expect(mocks.retire).not.toHaveBeenCalled();
    expect(mocks.ledgerList).not.toHaveBeenCalled();
    expect(mocks.ledgerAdd).not.toHaveBeenCalled();
    expect(useReapplyLedgerStore.getState().pending).toEqual({});
    expect(useReapplyLedgerStore.getState().busy).toEqual({});
  });

  it("この項目の規則だけを、表記と効く範囲（作品全体・場面名）つきで並べる", async () => {
    render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
    const first = await screen.findByTestId("codex-learned-rule-rev-1");
    expect(first).toHaveTextContent("「ミラ」→ この項目");
    expect(first).toHaveTextContent("作品全体");
    expect(screen.getByTestId("codex-learned-rule-rev-2")).toHaveTextContent(
      "「彼女」→ この項目第3章だけ",
    );
    expect(
      screen.queryByTestId("codex-learned-rule-rev-3"),
    ).not.toBeInTheDocument();
    expect(mocks.list).toHaveBeenCalledWith("project-1");
  });

  it("この項目の規則が無ければ何も出さない", async () => {
    mocks.list.mockResolvedValue([ruleRow({ entry_id: "entry-2" })]);
    const { container } = render(
      <LearnedRulesSection projectId="project-1" entryId="entry-1" />,
    );
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("［撤回］は確認の小窓を挟み、やめると何も呼ばない", async () => {
    const dialog = await openConfirm();
    expect(dialog).toHaveTextContent("この規則を撤回しますか？");
    expect(dialog).toHaveTextContent(
      "確認待ちの提案は、残りの規則に合わせて結び直します（無ければ元の結び先）。覚え直すには、同じ表記の提案が確認画面に必要です。",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    await waitFor(() =>
      expect(
        screen.queryByTestId("codex-learned-rules-confirm"),
      ).not.toBeInTheDocument(),
    );
    expect(mocks.retire).not.toHaveBeenCalled();
    expect(mocks.reapply).not.toHaveBeenCalled();
  });

  it("撤回すると、撤回した版の ID で当て直し、結果を理由ごとに知らせ、確認画面の控えを捨てる", async () => {
    mocks.reapply.mockResolvedValue({
      counts: { ...COUNTS, bound: 1, restored: 2, approved: 1, stale: 2 },
    });
    publishProjection();
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    const done = await screen.findByTestId("codex-learned-rules-done");
    expect(mocks.retire).toHaveBeenCalledWith("project-1", "rev-1");
    expect(mocks.reapply).toHaveBeenCalledWith("project-1", "retired-rev-1");
    expect(done).toHaveTextContent(
      "撤回しました。確認待ち 3 件の結び先を直しました。",
    );
    expect(
      screen.getByTestId("codex-learned-rules-not-fixed-approved"),
    ).toHaveTextContent("承認済み1");
    expect(
      screen.getByTestId("codex-learned-rules-not-fixed-stale"),
    ).toHaveTextContent(
      "解析の後に本文か Codex が変わった（解析し直すと効きます）2",
    );
    expect(
      screen.queryByTestId("codex-learned-rules-not-fixed-held"),
    ).not.toBeInTheDocument();
    expect(useCodexStructureExtractionStore.getState().projection).toBeNull();
  });

  it("当て直しが失敗しても規則は撤回済みで、控えを捨て、［もう一度反映する］で同じ版 ID を呼び直せる", async () => {
    mocks.reapply
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce({ counts: { ...COUNTS, restored: 1 } });
    publishProjection();
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    const failed = await screen.findByTestId("codex-learned-rules-failed");
    expect(failed).toHaveRole("alert");
    expect(failed).toHaveTextContent(
      "撤回しましたが、確認待ちへの反映に失敗しました",
    );
    expect(useCodexStructureExtractionStore.getState().projection).toBeNull();

    publishProjection();
    fireEvent.click(
      within(failed).getByRole("button", { name: "もう一度反映する" }),
    );
    expect(
      await screen.findByTestId("codex-learned-rules-done"),
    ).toHaveTextContent("撤回しました。確認待ち 1 件の結び先を直しました。");
    expect(mocks.retire).toHaveBeenCalledTimes(1);
    expect(mocks.reapply).toHaveBeenCalledTimes(2);
    expect(mocks.reapply).toHaveBeenLastCalledWith(
      "project-1",
      "retired-rev-1",
    );
    expect(useCodexStructureExtractionStore.getState().projection).toBeNull();
  });

  it("負の規則は読み上げ用の文と専用の撤回説明を出し、失敗時は撤回した版だけを再試行する", async () => {
    mocks.list.mockResolvedValue([ruleRow({ kind: "cannot-link-surface" })]);
    mocks.reapply.mockRejectedValueOnce(new Error("busy"));
    const dialog = await openConfirm();
    const row = screen.getByTestId("codex-learned-rule-rev-1");
    expect(row).toHaveTextContent("「ミラ」× この項目");
    expect(row).toHaveTextContent("作品全体");
    expect(
      within(row).getByText("「ミラ」をこの項目に結ばない"),
    ).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      "次の解析から、この項目はまた候補になります。今の確認待ちで外した結び先はそのままです。",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    const failed = await screen.findByTestId("codex-learned-rules-failed");
    fireEvent.click(
      within(failed).getByRole("button", { name: "もう一度反映する" }),
    );
    const done = await screen.findByTestId("codex-learned-rules-done");
    expect(done).not.toHaveTextContent("結び先を外しました");
    expect(mocks.retire).toHaveBeenCalledTimes(1);
    expect(mocks.reapply.mock.calls).toEqual([
      ["project-1", "retired-rev-1"],
      ["project-1", "retired-rev-1"],
    ]);
  });

  it("撤回そのものが失敗したら、当て直しを呼ばずに知らせ、確認画面の控えは捨てる", async () => {
    mocks.retire.mockRejectedValue(new Error("rejected"));
    publishProjection();
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("codex-learned-rules-done"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("codex-learned-rules-failed"),
    ).not.toBeInTheDocument();
    expect(useCodexStructureExtractionStore.getState().projection).toBeNull();
  });

  it("当て直しの前に撤回した版の ID を控え、成功したら控えから消す", async () => {
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    await screen.findByTestId("codex-learned-rules-done");
    expect(mocks.ledgerAdd).toHaveBeenCalledWith(
      "project-1",
      "retired-rev-1",
      "retire",
    );
    expect(mocks.ledgerRemove).toHaveBeenCalledWith(
      "project-1",
      "retired-rev-1",
    );
    expect(mocks.ledgerAdd.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.reapply.mock.invocationCallOrder[0]!,
    );
    expect(mocks.ledgerRemove.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.reapply.mock.invocationCallOrder[0]!,
    );
    expect(mocks.stored).toEqual([]);
  });

  it("反映の失敗の知らせが出ていても、別の規則を撤回でき、［もう一度反映する］は反映できていない撤回を全部まとめて当て直す", async () => {
    mocks.retire
      .mockResolvedValueOnce({ id: "retired-rev-1" })
      .mockResolvedValueOnce({ id: "retired-rev-2" });
    mocks.reapply
      .mockRejectedValueOnce(new Error("busy"))
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce({ counts: { ...COUNTS, bound: 1, approved: 1 } })
      .mockResolvedValueOnce({
        counts: { ...COUNTS, restored: 2, approved: 2, stale: 1 },
      });
    render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
    for (const id of ["rev-1", "rev-2"]) {
      const row = await screen.findByTestId(`codex-learned-rule-${id}`);
      const button = within(row).getByRole("button", { name: "撤回" });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      const dialog = await screen.findByTestId("codex-learned-rules-confirm");
      fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
      await screen.findByTestId("codex-learned-rules-failed");
      await waitFor(() => expect(button).toBeEnabled());
    }
    expect(mocks.stored).toEqual([
      { id: "retired-rev-1", kind: "retire" },
      { id: "retired-rev-2", kind: "retire" },
    ]);
    fireEvent.click(
      within(screen.getByTestId("codex-learned-rules-failed")).getByRole(
        "button",
        { name: "もう一度反映する" },
      ),
    );
    const done = await screen.findByTestId("codex-learned-rules-done");
    expect(mocks.reapply.mock.calls.slice(2)).toEqual([
      ["project-1", "retired-rev-1"],
      ["project-1", "retired-rev-2"],
    ]);
    expect(done).toHaveTextContent(
      "撤回しました。確認待ち 3 件の結び先を直しました。",
    );
    expect(
      screen.getByTestId("codex-learned-rules-not-fixed-approved"),
    ).toHaveTextContent("承認済み3");
    expect(mocks.stored).toEqual([]);
    expect(
      screen.queryByTestId("codex-learned-rules-failed"),
    ).not.toBeInTheDocument();
  });

  it("一部だけ失敗した時は、失敗した版だけを控えに残し、知らせは失敗のままにする", async () => {
    mocks.retire
      .mockResolvedValueOnce({ id: "retired-rev-1" })
      .mockResolvedValueOnce({ id: "retired-rev-2" });
    mocks.reapply
      .mockRejectedValueOnce(new Error("busy"))
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce({ counts: { ...COUNTS, bound: 1 } })
      .mockRejectedValueOnce(new Error("busy"));
    render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
    for (const id of ["rev-1", "rev-2"]) {
      const row = await screen.findByTestId(`codex-learned-rule-${id}`);
      const button = within(row).getByRole("button", { name: "撤回" });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      const dialog = await screen.findByTestId("codex-learned-rules-confirm");
      fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
      await screen.findByTestId("codex-learned-rules-failed");
      await waitFor(() => expect(button).toBeEnabled());
    }
    fireEvent.click(
      within(screen.getByTestId("codex-learned-rules-failed")).getByRole(
        "button",
        { name: "もう一度反映する" },
      ),
    );
    await waitFor(() => expect(mocks.reapply).toHaveBeenCalledTimes(4));
    await waitFor(() =>
      expect(mocks.stored).toEqual([{ id: "retired-rev-2", kind: "retire" }]),
    );
    expect(
      await screen.findByTestId("codex-learned-rules-failed"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("codex-learned-rules-done"),
    ).not.toBeInTheDocument();
  });

  it("実行中は「確認待ちの結び先を直しています」を出し、［撤回］と［もう一度反映する］を押せなくする。終わると知らせに替わる", async () => {
    let finish: (value: { counts: typeof COUNTS }) => void = () => {};
    mocks.reapply.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    const busy = await screen.findByTestId("codex-learned-rules-busy");
    expect(busy).toHaveTextContent("確認待ちの結び先を直しています");
    for (const id of ["rev-1", "rev-2"]) {
      expect(
        within(screen.getByTestId(`codex-learned-rule-${id}`)).getByRole(
          "button",
          { name: "撤回" },
        ),
      ).toBeDisabled();
    }
    expect(
      screen.queryByTestId("codex-learned-rules-done"),
    ).not.toBeInTheDocument();
    finish({ counts: { ...COUNTS, bound: 1 } });
    expect(
      await screen.findByTestId("codex-learned-rules-done"),
    ).toHaveTextContent("撤回しました。確認待ち 1 件の結び先を直しました。");
    expect(
      screen.queryByTestId("codex-learned-rules-busy"),
    ).not.toBeInTheDocument();
  });

  it("実行中にタブを離れて戻っても、実行中の表示が続き、終わると控えは消える", async () => {
    let finish: (value: { counts: typeof COUNTS }) => void = () => {};
    mocks.reapply.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = render(
      <LearnedRulesSection projectId="project-1" entryId="entry-1" />,
    );
    const row = await screen.findByTestId("codex-learned-rule-rev-1");
    fireEvent.click(within(row).getByRole("button", { name: "撤回" }));
    const dialog = await screen.findByTestId("codex-learned-rules-confirm");
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    await screen.findByTestId("codex-learned-rules-busy");
    first.unmount();
    render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
    expect(
      await screen.findByTestId("codex-learned-rules-busy"),
    ).toBeInTheDocument();
    finish({ counts: COUNTS });
    await waitFor(() =>
      expect(
        screen.queryByTestId("codex-learned-rules-busy"),
      ).not.toBeInTheDocument(),
    );
    expect(mocks.stored).toEqual([]);
  });

  it("反映の失敗の知らせは、タブを離れても、別の項目のタブでも出て、そこから呼び直せる", async () => {
    mocks.reapply
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce({ counts: { ...COUNTS, bound: 2 } });
    const first = render(
      <LearnedRulesSection projectId="project-1" entryId="entry-1" />,
    );
    const row = await screen.findByTestId("codex-learned-rule-rev-1");
    fireEvent.click(within(row).getByRole("button", { name: "撤回" }));
    const dialog = await screen.findByTestId("codex-learned-rules-confirm");
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    await screen.findByTestId("codex-learned-rules-failed");
    first.unmount();

    // この項目の規則が無い別の項目のタブにも出る（当て直しは作品全体に効く）。
    mocks.list.mockResolvedValue([]);
    render(<LearnedRulesSection projectId="project-1" entryId="entry-9" />);
    const failed = await screen.findByTestId("codex-learned-rules-failed");
    fireEvent.click(
      within(failed).getByRole("button", { name: "もう一度反映する" }),
    );
    expect(
      await screen.findByTestId("codex-learned-rules-done"),
    ).toHaveTextContent("撤回しました。確認待ち 2 件の結び先を直しました。");
    expect(mocks.reapply).toHaveBeenLastCalledWith(
      "project-1",
      "retired-rev-1",
    );
  });

  it("アプリを閉じて開き直しても（控えを作品設定から読み直すと）、反映の失敗の知らせと［もう一度反映する］が出る", async () => {
    mocks.stored.push({ id: "retired-rev-7", kind: "retire" });
    mocks.list.mockResolvedValue([]);
    mocks.reapply.mockResolvedValue({ counts: { ...COUNTS, restored: 1 } });
    render(<LearnedRulesSection projectId="project-1" entryId="entry-9" />);
    const failed = await screen.findByTestId("codex-learned-rules-failed");
    expect(failed).toHaveTextContent(
      "撤回しましたが、確認待ちへの反映に失敗しました",
    );
    fireEvent.click(
      within(failed).getByRole("button", { name: "もう一度反映する" }),
    );
    expect(
      await screen.findByTestId("codex-learned-rules-done"),
    ).toHaveTextContent("撤回しました。確認待ち 1 件の結び先を直しました。");
    expect(mocks.reapply).toHaveBeenCalledWith("project-1", "retired-rev-7");
    expect(mocks.stored).toEqual([]);
  });

  it("覚えるの失敗の控えは、追跡タブには出さない（確認画面に出す）", async () => {
    useReapplyLedgerStore.setState({
      pending: {
        [workspaceKey("project-1", "/ws")]: [
          { id: "learned-rev-1", kind: "learn" },
        ],
      },
    });
    mocks.list.mockResolvedValue([]);
    const { container } = render(
      <LearnedRulesSection projectId="project-1" entryId="entry-9" />,
    );
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("別の作品の控えは出さない", async () => {
    useReapplyLedgerStore.setState({
      pending: {
        [workspaceKey("project-2", "/ws")]: [
          { id: "retired-rev-9", kind: "retire" },
        ],
      },
    });
    mocks.list.mockResolvedValue([]);
    const { container } = render(
      <LearnedRulesSection projectId="project-1" entryId="entry-9" />,
    );
    await waitFor(() => expect(mocks.ledgerList).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("控えを作品設定に書けなくても、当て直しは続け、失敗の知らせはこのアプリの間は出る", async () => {
    mocks.ledgerAdd.mockRejectedValue(new Error("disk"));
    mocks.reapply.mockRejectedValue(new Error("busy"));
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    expect(
      await screen.findByTestId("codex-learned-rules-failed"),
    ).toBeInTheDocument();
    expect(mocks.reapply).toHaveBeenCalledWith("project-1", "retired-rev-1");
  });

  describe("場面名", () => {
    function sceneRule() {
      mocks.list.mockResolvedValue([
        ruleRow({
          id: "rev-9",
          rule_id: "rule-9",
          scope_kind: "exact",
          scope_scene_id: "scene-gone",
        }),
      ]);
    }

    it("木を読み込んだ作品に無い場面は「見つからない場面だけ」と出し、規則は撤回できる", async () => {
      sceneRule();
      render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
      const row = await screen.findByTestId("codex-learned-rule-rev-9");
      expect(row).toHaveTextContent("見つからない場面だけ");
      expect(row).not.toHaveTextContent("(無題)");
      expect(within(row).getByRole("button", { name: "撤回" })).toBeEnabled();
    });

    it("題が空の場面は、これまでどおり「(無題)だけ」と出す", async () => {
      sceneRule();
      useTreeStore.setState({
        scenes: [{ id: "scene-gone", title: "", sortOrder: "a" }],
      });
      render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
      const row = await screen.findByTestId("codex-learned-rule-rev-9");
      expect(row).toHaveTextContent("(無題)だけ");
      expect(row).not.toHaveTextContent("見つからない");
    });

    it("木をまだ読み込んでいない作品では、場面が無いと決めつけない", async () => {
      sceneRule();
      useTreeStore.setState({ scenes: [], hydratedProjectId: "project-2" });
      render(<LearnedRulesSection projectId="project-1" entryId="entry-1" />);
      const row = await screen.findByTestId("codex-learned-rule-rev-9");
      expect(row).not.toHaveTextContent("見つからない");
    });
  });
});
