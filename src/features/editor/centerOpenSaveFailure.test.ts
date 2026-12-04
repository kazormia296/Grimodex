// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("sonner", () => ({
  toast: Object.assign(
    (message: string) => {
      toasts.push(message);
    },
    {
      error: (message: string) => {
        toasts.push(message);
      },
    },
  ),
}));

import {
  leaveUnsavedDetail,
  planUnsavedDetailExit,
  watchOpenedTabs,
} from "./centerOpenSaveFailure";
import { useTabStore, type TabEntry } from "./tabStore";
import { useTreeStore } from "@/features/tree/treeStore";

const tab = (nodeId: string, extra: Partial<TabEntry> = {}): TabEntry => ({
  nodeId,
  isPreview: false,
  contentType: "codex",
  ...extra,
});

const plan = (input: Partial<Parameters<typeof planUnsavedDetailExit>[0]>) => {
  const exit = planUnsavedDetailExit({
    tabs: [tab("a"), tab("x"), tab("b")],
    failedId: "x",
    heldId: null,
    heldPhaseId: null,
    opened: null,
    tried: new Set(["x"]),
    ...input,
  });
  return {
    ids: exit.tabs.map((t) => t.nodeId),
    activeId: exit.activeId,
    keep: exit.keep,
  };
};
const justOpened = { nodeId: "x", replaced: null };

describe("中央を開けなかった時のタブの並び", () => {
  it("前の文書のタブへ戻り、今回開いたタブだけ閉じる", () => {
    expect(plan({ heldId: "b", opened: justOpened })).toEqual({
      ids: ["a", "b"],
      activeId: "b",
      keep: "b",
    });
    expect(plan({ heldId: "b" })).toEqual({
      ids: ["a", "x", "b"],
      activeId: "b",
      keep: "b",
    });
  });

  it("開く操作が捨てたプレビューのタブは、元の位置に戻す", () => {
    const preview = tab("p", { isPreview: true });
    expect(
      plan({
        tabs: [tab("a"), tab("b"), tab("x")],
        heldId: "p",
        opened: { nodeId: "x", replaced: { tab: preview, index: 1 } },
      }),
    ).toEqual({ ids: ["a", "p", "b"], activeId: "p", keep: "p" });
  });

  it("裏にあったプレビューのタブが捨てられた時も戻し、前面は変えない", () => {
    const preview = tab("p", { isPreview: true });
    const replaced = { nodeId: "x", replaced: { tab: preview, index: 0 } };
    expect(
      plan({ tabs: [tab("b"), tab("x")], heldId: "b", opened: replaced }),
    ).toEqual({ ids: ["p", "b"], activeId: "b", keep: "b" });
    // 戻り先の文書が無くても、捨てられたプレビューは戻す。
    expect(plan({ tabs: [tab("x")], opened: replaced })).toEqual({
      ids: ["p"],
      activeId: "p",
      keep: null,
    });
  });

  it("前の文書のタブが閉じられていれば戻らない（読み直さない指定も出さない）", () => {
    expect(plan({ heldId: "gone", opened: justOpened })).toEqual({
      ids: ["a", "b"],
      activeId: "b",
      keep: null,
    });
    expect(plan({ heldId: "gone" })).toEqual({
      ids: ["a", "x", "b"],
      activeId: "b",
      keep: null,
    });
  });

  it("戻り先が無ければ、今回開いたタブと唯一のタブは閉じる", () => {
    expect(plan({ opened: justOpened })).toEqual({
      ids: ["a", "b"],
      activeId: "b",
      keep: null,
    });
    expect(plan({ tabs: [tab("x")] })).toEqual({
      ids: [],
      activeId: null,
      keep: null,
    });
  });

  it("戻り先が無く前からあるタブは残して隣を出す。読めた隣が無ければ閉じる", () => {
    expect(plan({})).toEqual({
      ids: ["a", "x", "b"],
      activeId: "b",
      keep: null,
    });
    expect(plan({ tried: new Set(["x", "b"]) })).toEqual({
      ids: ["a", "x", "b"],
      activeId: "a",
      keep: null,
    });
    expect(plan({ tried: new Set(["x", "a", "b"]) })).toEqual({
      ids: ["a", "b"],
      activeId: "b",
      keep: null,
    });
  });

  it("同じ項目の別の Phase を開こうとした時は、指定を戻して今の表示を保つ", () => {
    const tabs = [tab("x", { overridePhaseId: "next" })];
    const exit = planUnsavedDetailExit({
      tabs,
      failedId: "x",
      heldId: "x",
      heldPhaseId: "shown",
      opened: justOpened,
      tried: new Set(["x"]),
    });
    expect(exit).toEqual({
      tabs: [tab("x", { overridePhaseId: "shown" })],
      activeId: "x",
      keep: "x",
    });
    expect(plan({ tabs: [tab("x")], heldId: "x", heldPhaseId: null })).toEqual({
      ids: ["x"],
      activeId: "x",
      keep: null,
    });
  });
});

describe("今回の操作で開いたタブの記録", () => {
  const state = () => useTabStore.getState();
  const ids = () => state().tabs.map((t) => t.nodeId);
  /** 戻り先の無い失敗：今回開いたタブは閉じ、前からあるタブは残る。 */
  const fail = (nodeId: string) => {
    leaveUnsavedDetail({
      pane: {},
      nodeId,
      groupIndex: 0,
      heldId: null,
      heldPhaseId: null,
    });
    return ids();
  };

  beforeEach(() => {
    watchOpenedTabs();
    toasts.length = 0;
    useTabStore.setState({
      tabs: [],
      activeTabId: null,
      secondaryTabs: [],
      secondaryActiveTabId: null,
      secondaryGroupOpen: false,
      activeGroupIndex: 0,
      tabStateHydrated: true,
      tabStateProjectId: null,
    });
    useTabStore.setState({ tabs: [tab("b")], activeTabId: "b" });
  });

  it("開いて前面のままのタブは、今回開いたタブ", () => {
    state().openCodexTab("x");
    state().setActiveGroup(0);
    expect(fail("x")).toEqual(["b"]);
    expect(toasts).toHaveLength(1);
  });

  it("一度ほかを前面にしたタブは、前からあるタブ", () => {
    state().openCodexTab("x");
    state().setActiveTab("b");
    state().setActiveTab("x");
    expect(fail("x")).toEqual(["b", "x"]);
  });

  it("復元で入ったタブは、前からあるタブ", () => {
    useTabStore.setState({ tabStateHydrated: false });
    useTabStore.setState({
      tabs: [tab("x"), tab("b")],
      activeTabId: "x",
      tabStateHydrated: true,
    });
    expect(fail("x")).toEqual(["x", "b"]);
  });

  it("もう片方の面から移したタブは、前からあるタブ", () => {
    useTabStore.setState({
      secondaryTabs: [tab("x")],
      secondaryActiveTabId: "x",
      secondaryGroupOpen: true,
    });
    state().moveTabBetweenGroups("x", 1, 0);
    expect(fail("x")).toEqual(["b", "x"]);
  });

  it("開く操作が捨てた裏のプレビューのタブは、閉じる時に戻す", () => {
    useTabStore.setState({
      tabs: [tab("p", { isPreview: true }), tab("b")],
      activeTabId: "b",
    });
    state().openCodexTab("x");
    expect(fail("x")).toEqual(["p", "b"]);
  });

  it("閉じた後の前面が場面のタブなら、active scene も合わせる", () => {
    const setActiveScene = vi.spyOn(useTreeStore.getState(), "setActiveScene");
    useTabStore.setState({
      tabs: [tab("s", { contentType: "scene" })],
      activeTabId: "s",
    });
    state().openCodexTab("x");
    expect(fail("x")).toEqual(["s"]);
    expect(setActiveScene).toHaveBeenCalledWith("s");
    setActiveScene.mockRestore();
  });

  it("pane が持つ文書のタブが閉じられた後も、行き来を繰り返さない", () => {
    useTabStore.setState({ tabs: [tab("b"), tab("x"), tab("y")] });
    state().setActiveTab("x");
    useTabStore.setState({ tabs: [tab("x"), tab("y")] });
    const pane = {};
    // pane は閉じられたタブの文書を持ったまま、前からある 2 つが交互に失敗する。
    const failIn = (nodeId: string) => {
      leaveUnsavedDetail({
        pane,
        nodeId,
        groupIndex: 0,
        heldId: "gone",
        heldPhaseId: null,
      });
      return { ids: ids(), active: state().activeTabId };
    };
    expect(failIn("x")).toEqual({ ids: ["x", "y"], active: "y" });
    expect(failIn("y")).toEqual({ ids: ["x"], active: "x" });
    expect(failIn("x")).toEqual({ ids: [], active: null });
  });

  it("利用者がもう別のタブを前面にしていれば、タブに触らず通知だけ出す", () => {
    useTabStore.setState({ tabs: [tab("b"), tab("c")], activeTabId: "c" });
    state().openCodexTab("x");
    state().setActiveTab("b");
    // pane がまだ c を持っていても、利用者が移った b から引き戻さない。
    leaveUnsavedDetail({
      pane: {},
      nodeId: "x",
      groupIndex: 0,
      heldId: "c",
      heldPhaseId: null,
    });
    expect(ids()).toEqual(["b", "c", "x"]);
    expect(state().activeTabId).toBe("b");
    expect(toasts).toHaveLength(1);
  });

  it("pane の持つ文書が変われば、前に読めなかった項目を忘れる", () => {
    // 前から開いていたタブにする（直接足しただけでは「今回開いた」になる）。
    useTabStore.setState({ tabs: [tab("b"), tab("x"), tab("y")] });
    state().setActiveTab("x");
    useTabStore.setState({ tabs: [tab("x"), tab("y")] });
    const pane = {};
    const failIn = (nodeId: string, heldId: string) => {
      leaveUnsavedDetail({
        pane,
        nodeId,
        groupIndex: 0,
        heldId,
        heldPhaseId: null,
      });
      return { ids: ids(), active: state().activeTabId };
    };
    expect(failIn("x", "gone")).toEqual({ ids: ["x", "y"], active: "y" });
    expect(failIn("y", "other-gone")).toEqual({
      ids: ["x", "y"],
      active: "x",
    });
  });

  it("左の面で前の文書へ戻る時は、左を操作中の面にする", () => {
    useTabStore.setState({
      tabs: [tab("b"), tab("x")],
      activeTabId: "x",
      secondaryTabs: [tab("z")],
      secondaryActiveTabId: "z",
      secondaryGroupOpen: true,
      activeGroupIndex: 1,
    });
    leaveUnsavedDetail({
      pane: {},
      nodeId: "x",
      groupIndex: 0,
      heldId: "b",
      heldPhaseId: null,
    });
    expect(state().activeTabId).toBe("b");
    expect(state().activeGroupIndex).toBe(0);
  });
});
