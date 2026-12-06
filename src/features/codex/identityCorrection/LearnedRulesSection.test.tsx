// @vitest-environment happy-dom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexStructureExtractionReviewProjection,
} from "../codexStructureExtractionStore";
import { ruleRow } from "./ruleRowFixture";
import LearnedRulesSection from "./LearnedRulesSection";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  retire: vi.fn(),
  reapply: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("../identityCorrectionApi", () => ({
  listIdentityCorrectionRules: mocks.list,
  retireIdentityCorrectionRule: mocks.retire,
  reapplyIdentityCorrectionRule: mocks.reapply,
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

const COUNTS = {
  bound: 0,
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
    resetCodexStructureExtractionStoreForTests();
    useTreeStore.setState({
      scenes: [{ id: "scene-3", title: "第3章", sortOrder: "a" }],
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

  it("反映の失敗の知らせが出ている間は、別の規則の［撤回］を押せない", async () => {
    mocks.reapply.mockRejectedValue(new Error("busy"));
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回する" }));
    await screen.findByTestId("codex-learned-rules-failed");
    for (const id of ["rev-1", "rev-2"]) {
      expect(
        within(screen.getByTestId(`codex-learned-rule-${id}`)).getByRole(
          "button",
          { name: "撤回" },
        ),
      ).toBeDisabled();
    }
  });
});
