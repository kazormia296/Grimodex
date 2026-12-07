/**
 * 同じ文書（TabEntry.nodeId）は、2 つの group（左右）に同時に出さない（問 135）。
 * 左右に同じ文書が出ると、保存・元に戻す・通知が 2 つの画面で食い違うため。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { debugLog } from "@/lib/debugLog";
import {
  clearExternalEditConflictRegistry,
  registerExternalEditConflict,
} from "@/lib/externalEditConflictRegistry";
import { reduceTabState, type TabReducerState } from "./tabReducer";
import { parseTabPersistence } from "./tabPersistence";
import { useTabStore, type TabEntry } from "./tabStore";

const scene = (nodeId: string, isPreview = false): TabEntry => ({
  nodeId,
  isPreview,
  contentType: "scene",
});
const codex = (nodeId: string, overridePhaseId: string | null = null) =>
  ({
    nodeId,
    isPreview: false,
    contentType: "codex",
    overridePhaseId,
  }) satisfies TabEntry;
const ids = (tabs: TabEntry[]) => tabs.map((tab) => tab.nodeId);

/** 左 [A,B]（前面 A）、右 [C,D]（前面 C）。 */
function split(over: Partial<TabReducerState> = {}): TabReducerState {
  return {
    tabs: [scene("A"), scene("B")],
    activeTabId: "A",
    secondaryTabs: [scene("C"), scene("D")],
    secondaryActiveTabId: "C",
    secondaryGroupOpen: true,
    activeGroupIndex: 0,
    splitDirection: "right",
    ...over,
  };
}

describe("tabReducer：同じ文書は 1 つの group だけ", () => {
  it.each([
    ["preview/open", { type: "preview/open", nodeId: "D" } as const],
    ["pinned/open", { type: "pinned/open", nodeId: "D" } as const],
  ])("%s：右にある文書は左に足さず、右の tab を前面にする", (_name, action) => {
    const next = reduceTabState(split(), action);
    expect(ids(next.tabs)).toEqual(["A", "B"]);
    expect(next.activeTabId).toBe("A");
    expect(ids(next.secondaryTabs)).toEqual(["C", "D"]);
    expect(next.secondaryActiveTabId).toBe("D");
    expect(next.activeGroupIndex).toBe(1);
  });

  it("preview/open：右にある文書を開いても、左のプレビューは捨てない", () => {
    const next = reduceTabState(
      split({ tabs: [scene("A"), scene("P", true)] }),
      { type: "preview/open", nodeId: "D" },
    );
    expect(ids(next.tabs)).toEqual(["A", "P"]);
    expect(ids(next.secondaryTabs)).toEqual(["C", "D"]);
  });

  it("codex/open：右にある項目は、右で Phase の指定を更新して前面にする（左に足さない）", () => {
    const next = reduceTabState(
      split({
        secondaryTabs: [codex("X"), scene("D")],
        secondaryActiveTabId: "D",
      }),
      { type: "codex/open", entryId: "X", phaseId: "phase-1" },
    );
    expect(ids(next.tabs)).toEqual(["A", "B"]);
    expect(next.secondaryTabs[0]).toMatchObject({
      nodeId: "X",
      overridePhaseId: "phase-1",
    });
    expect(next.secondaryActiveTabId).toBe("X");
    expect(next.activeGroupIndex).toBe(1);
  });

  it("snippet/open・chronicle-event/open：右にある項目は左に足さない", () => {
    const base = split({
      secondaryTabs: [
        { nodeId: "S", isPreview: false, contentType: "snippet" },
        {
          nodeId: "E",
          isPreview: false,
          contentType: "chronicle_event",
          label: "旧",
        },
      ],
      secondaryActiveTabId: "S",
    });
    const snippet = reduceTabState(base, {
      type: "snippet/open",
      snippetId: "S",
    });
    expect(ids(snippet.tabs)).toEqual(["A", "B"]);
    expect(snippet.activeGroupIndex).toBe(1);
    const event = reduceTabState(base, {
      type: "chronicle-event/open",
      eventId: "E",
      label: "新",
    });
    expect(ids(event.tabs)).toEqual(["A", "B"]);
    expect(event.secondaryTabs[1]).toMatchObject({ nodeId: "E", label: "新" });
    expect(event.secondaryActiveTabId).toBe("E");
    expect(event.activeGroupIndex).toBe(1);
  });

  it("secondary/open：左にある文書は複写せず、右へ移す（左は隣の tab が前面）", () => {
    const next = reduceTabState(split(), {
      type: "secondary/open",
      nodeId: "A",
      direction: "below",
    });
    expect(ids(next.tabs)).toEqual(["B"]);
    expect(next.activeTabId).toBe("B");
    expect(ids(next.secondaryTabs)).toEqual(["C", "D", "A"]);
    expect(next.secondaryActiveTabId).toBe("A");
    expect(next.activeGroupIndex).toBe(1);
    expect(next.splitDirection).toBe("below");
  });

  it("secondary/open：左の唯一の tab を移すと、左は空になる（空のエディタ）", () => {
    const next = reduceTabState(
      split({
        tabs: [codex("X", "phase-1")],
        activeTabId: "X",
        secondaryTabs: [],
      }),
      { type: "secondary/open", nodeId: "X" },
    );
    expect(next.tabs).toEqual([]);
    expect(next.activeTabId).toBeNull();
    expect(next.secondaryTabs[0]).toMatchObject({
      nodeId: "X",
      contentType: "codex",
      overridePhaseId: "phase-1",
    });
  });

  it("secondary/open：どちらの group にも無い文書は、これまでどおり右へ足す", () => {
    const next = reduceTabState(split(), {
      type: "secondary/open",
      nodeId: "Z",
    });
    expect(ids(next.tabs)).toEqual(["A", "B"]);
    expect(ids(next.secondaryTabs)).toEqual(["C", "D", "Z"]);
  });
});

describe("tabStore：同じ文書は 1 つの group だけ", () => {
  function setGroups(state: Partial<ReturnType<typeof useTabStore.getState>>) {
    useTabStore.setState({
      tabs: [scene("A"), scene("B")],
      activeTabId: "A",
      secondaryTabs: [scene("C"), scene("D")],
      secondaryActiveTabId: "C",
      secondaryGroupOpen: true,
      activeGroupIndex: 0,
      isLinearMode: false,
      ...state,
    });
  }
  const state = () => useTabStore.getState();

  beforeEach(() => {
    clearExternalEditConflictRegistry();
    setGroups({});
  });
  afterEach(() => {
    clearExternalEditConflictRegistry();
    vi.restoreAllMocks();
  });

  it("外から左の配列を書き込んで重複させても、書いた側が持ち、もう片方から外れる（記録も残す）", () => {
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    useTabStore.setState({
      tabs: [scene("A"), scene("B"), scene("C")],
      activeTabId: "C",
    });
    expect(ids(state().tabs)).toEqual(["A", "B", "C"]);
    expect(ids(state().secondaryTabs)).toEqual(["D"]);
    // 外れた tab が前面だった group は、残った tab を前面にする。
    expect(state().secondaryActiveTabId).toBe("D");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("外から右の配列を書き込んで重複させても、左から外れ、左の前面が残った tab に替わる", () => {
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    useTabStore.setState({
      secondaryTabs: [scene("C"), scene("D"), scene("A")],
    });
    expect(ids(state().tabs)).toEqual(["B"]);
    expect(state().activeTabId).toBe("B");
    expect(ids(state().secondaryTabs)).toEqual(["C", "D", "A"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("重複が無い更新は、配列に無い前面の id（保存失敗で元の文書へ戻す印）を直さない", () => {
    // pre-switch の保存が失敗した時、置き換えられたプレビューの id を前面へ戻す。
    // その tab は配列に無いが、保存できなかった下書きを持つ画面を残すための印なので、
    // 不変条件の網は触らない（触ると、同じ切替を繰り返して下書きを取り残す）。
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    useTabStore.setState({ tabs: [scene("Q")], activeTabId: "P" });
    expect(state().activeTabId).toBe("P");
    useTabStore.setState({
      secondaryTabs: [scene("R")],
      secondaryActiveTabId: "S",
    });
    expect(state().secondaryActiveTabId).toBe("S");
    expect(warn).not.toHaveBeenCalled();
  });

  it("重複が無い更新は、記録を残さない", () => {
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    useTabStore.setState({ tabs: [scene("A")], activeTabId: "A" });
    useTabStore.getState().openPinned("Z");
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["openPinned", () => useTabStore.getState().openPinned("D")],
    ["openPreview", () => useTabStore.getState().openPreview("D")],
    ["ensureTab", () => useTabStore.getState().ensureTab("D")],
  ])("%s：右にある文書は、左に足さず右の tab を前面にする", (_name, run) => {
    run();
    expect(ids(state().tabs)).toEqual(["A", "B"]);
    expect(ids(state().secondaryTabs)).toEqual(["C", "D"]);
    expect(state().secondaryActiveTabId).toBe("D");
    expect(state().activeGroupIndex).toBe(1);
  });

  it("右の前面の文書に外部の書込みの競合がある間は、右の別の tab へ切り替えない", () => {
    registerExternalEditConflict("tree:C", {
      documentId: "C",
      documentKind: "tree",
    });
    useTabStore.getState().openPinned("D");
    expect(state().secondaryActiveTabId).toBe("C");
    expect(ids(state().tabs)).toEqual(["A", "B"]);
  });

  it("openInSecondaryGroup：左にある文書は右へ移り、左に残らない", () => {
    useTabStore.getState().openInSecondaryGroup("A");
    expect(ids(state().tabs)).toEqual(["B"]);
    expect(state().activeTabId).toBe("B");
    expect(ids(state().secondaryTabs)).toEqual(["C", "D", "A"]);
    expect(state().secondaryActiveTabId).toBe("A");
  });

  it("closeSecondaryGroup：右の tab を捨てず、左の後ろへ戻す", () => {
    useTabStore.getState().closeSecondaryGroup();
    expect(ids(state().tabs)).toEqual(["A", "B", "C", "D"]);
    expect(state().activeTabId).toBe("A");
    expect(state().secondaryTabs).toEqual([]);
    expect(state().secondaryActiveTabId).toBeNull();
    expect(state().secondaryGroupOpen).toBe(false);
    expect(state().activeGroupIndex).toBe(0);
  });

  it("closeSecondaryGroup：右にフォーカスがあった時は、右の前面だった tab が左の前面になる", () => {
    setGroups({ activeGroupIndex: 1, secondaryActiveTabId: "D" });
    useTabStore.getState().closeSecondaryGroup();
    expect(ids(state().tabs)).toEqual(["A", "B", "C", "D"]);
    expect(state().activeTabId).toBe("D");
  });

  it("closeSecondaryGroup：左が空でも、右の tab が左へ戻る", () => {
    setGroups({ tabs: [], activeTabId: null, activeGroupIndex: 1 });
    useTabStore.getState().closeSecondaryGroup();
    expect(ids(state().tabs)).toEqual(["C", "D"]);
    expect(state().activeTabId).toBe("C");
  });

  it("linear へ入る時は、分割の右の tab を捨てず左へ戻す", () => {
    useTabStore.getState().toggleLinearMode();
    expect(state().isLinearMode).toBe(true);
    expect(ids(state().tabs)).toEqual(["A", "B", "C", "D"]);
    expect(state().secondaryTabs).toEqual([]);
    expect(state().secondaryGroupOpen).toBe(false);
  });

  it("linear の間は、右へ開く・移す・空の右を作る操作は何もしない", () => {
    setGroups({
      secondaryTabs: [],
      secondaryActiveTabId: null,
      secondaryGroupOpen: false,
      isLinearMode: true,
    });
    useTabStore.getState().openInSecondaryGroup("A");
    useTabStore.getState().openInSecondaryGroupDirectional("A", "below");
    useTabStore.getState().createEmptySecondaryGroup("right");
    useTabStore.getState().moveTabBetweenGroups("A", 0, 1, undefined, "right");
    expect(ids(state().tabs)).toEqual(["A", "B"]);
    expect(state().secondaryTabs).toEqual([]);
    expect(state().secondaryGroupOpen).toBe(false);
  });
});

describe("tabPersistence：保存済みレイアウトの重複は読む時に 1 つにする", () => {
  const snapshot = (over: Record<string, unknown>) =>
    JSON.stringify({
      tabs: [scene("A"), scene("B")],
      activeTabId: "A",
      secondaryTabs: [scene("A")],
      secondaryActiveTabId: "A",
      secondaryGroupOpen: true,
      activeGroupIndex: 0,
      splitDirection: "right",
      isLinearMode: false,
      ...over,
    });

  it("v2.0.10 の A|A（左にフォーカス）：左に残し、空になった右の group は閉じる", () => {
    const parsed = parseTabPersistence(snapshot({}));
    expect(ids(parsed.tabs)).toEqual(["A", "B"]);
    expect(parsed.activeTabId).toBe("A");
    expect(parsed.secondaryTabs).toEqual([]);
    expect(parsed.secondaryActiveTabId).toBeNull();
    expect(parsed.secondaryGroupOpen).toBe(false);
    expect(parsed.activeGroupIndex).toBe(0);
  });

  it("A|A（右にフォーカス）：右に残し、左から外す（左の前面は残った tab）", () => {
    const parsed = parseTabPersistence(snapshot({ activeGroupIndex: 1 }));
    expect(ids(parsed.tabs)).toEqual(["B"]);
    expect(parsed.activeTabId).toBe("B");
    expect(ids(parsed.secondaryTabs)).toEqual(["A"]);
    expect(parsed.secondaryGroupOpen).toBe(true);
    expect(parsed.activeGroupIndex).toBe(1);
  });

  it("同じ group の中の重複も 1 つにする", () => {
    const parsed = parseTabPersistence(
      snapshot({
        tabs: [scene("A"), scene("A"), scene("B")],
        secondaryTabs: [],
      }),
    );
    expect(ids(parsed.tabs)).toEqual(["A", "B"]);
  });

  it("重複が無い分割と、空のまま開いている右の group は、そのまま残す", () => {
    const kept = parseTabPersistence(
      snapshot({ secondaryTabs: [scene("C")], secondaryActiveTabId: "C" }),
    );
    expect(ids(kept.tabs)).toEqual(["A", "B"]);
    expect(ids(kept.secondaryTabs)).toEqual(["C"]);
    const empty = parseTabPersistence(
      snapshot({ secondaryTabs: [], secondaryActiveTabId: null }),
    );
    expect(empty.secondaryGroupOpen).toBe(true);
  });
});
