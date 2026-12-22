// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openEditorDocument } from "@/application/editor/openEditorDocument";
import { runAppCommand } from "@/features/commands/appCommandRegistry";
import { useTreeStore } from "@/features/tree/treeStore";
import { debugLog } from "@/lib/debugLog";
import i18next from "@/lib/i18n";
import { leaveUnsavedDetail, watchOpenedTabs } from "./centerOpenSaveFailure";
import { handlePreSwitchFlushFailure } from "./document/editorSwitchPolicy";
import { defaultEditorNavigationPorts } from "./editorNavigationPorts";
import { TabBar } from "./TabBar";
import { TabContextMenu } from "./TabContextMenu";
import { useTabStore, type TabEntry } from "./tabStore";

const h = vi.hoisted(() => ({
  flush: vi.fn(),
  pending: new Set<string>(),
  toast: vi.fn(),
}));
vi.mock("@/hooks/useAutoSave", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useAutoSave")>()),
  flushAutoSavesForEntity: h.flush,
  hasPendingOrFailedAutoSaveForEntity: (_kind: string, id: string) =>
    h.pending.has(id),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: { error: h.toast },
}));

const state = useTabStore.getState;
const tab = (nodeId: string, extra: Partial<TabEntry> = {}): TabEntry => ({
  nodeId,
  contentType: "scene",
  isPreview: false,
  ...extra,
});
const ids = () =>
  [state().tabs, state().secondaryTabs].map((tabs) =>
    tabs.map((tab) => tab.nodeId),
  );
const command = (id: "splitVertical" | "splitHorizontal") =>
  runAppCommand(id, {
    phoneWorkspace: false,
    runtimeCapabilities: { genericProjectTransfer: false },
    onToggleExport: vi.fn(),
    onOpenSettings: vi.fn(),
  });
const failureMessage = () => i18next.t("editor.tab.moveSaveFailed");

function pendingSave(...nodeIds: string[]) {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const save = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  for (const id of nodeIds) h.pending.add(id);
  h.flush.mockImplementation((_kind: string, id: string) =>
    save.then(() => {
      h.pending.delete(id);
    }),
  );
  return { resolve, reject };
}

beforeEach(() => {
  h.pending.clear();
  h.flush.mockReset();
  h.toast.mockClear();
  useTabStore.setState({
    tabs: [tab("a"), tab("b")],
    activeTabId: "a",
    secondaryTabs: [tab("c"), tab("d")],
    secondaryActiveTabId: "c",
    activeGroupIndex: 0,
    secondaryGroupOpen: true,
    splitDirection: "right",
    isLinearMode: false,
    tabStateHydrated: true,
    tabStateProjectId: null,
  });
  useTreeStore.setState({ activeSceneId: "c" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("同じ文書を左右に開かない分割操作", () => {
  it("右にフォーカスがあれば、分割コマンドは向きだけ変える", () => {
    state().setActiveGroup(1);
    command("splitHorizontal");
    expect(state().splitDirection).toBe("below");
    expect(ids()).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(state().secondaryActiveTabId).toBe("c");
  });

  it("左にフォーカスがあれば、分割コマンドは指定した向きへタブを移す", () => {
    const move = vi.spyOn(state(), "moveTabBetweenGroups");
    command("splitHorizontal");
    expect(move).toHaveBeenCalledExactlyOnceWith("a", 0, 1, undefined, "below");
    expect(state().splitDirection).toBe("below");
    expect(ids()).toEqual([["b"], ["c", "d", "a"]]);
  });

  it("分割コマンドは保存が終わってから左のタブを移す", async () => {
    const save = pendingSave("a");
    command("splitVertical");
    expect(h.flush).toHaveBeenCalledWith("tree", "a");
    expect(ids()).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    await act(() => save.resolve());
    expect(ids()).toEqual([["b"], ["c", "d", "a"]]);
  });

  it("分割コマンドの保存に失敗したら移さず通知する", async () => {
    const save = pendingSave("a");
    command("splitHorizontal");
    expect(h.flush).toHaveBeenCalledWith("tree", "a");
    await act(() => save.reject(new Error("save failed")));
    expect(ids()).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(state().splitDirection).toBe("right");
    expect(h.toast).toHaveBeenCalledWith(failureMessage(), expect.anything());
  });

  it("linear 中は分割コマンドを使えない", () => {
    useTabStore.setState({ isLinearMode: true });
    expect(command("splitVertical")).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(ids()).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it.each([
    ["splitRight", "right"],
    ["splitBelow", "below"],
  ] as const)(
    "右クリックの %s は保存後に移し、場面を同期する",
    async (key, direction) => {
      const save = pendingSave("a");
      render(
        <TabContextMenu
          nodeId="a"
          groupIndex={0}
          x={0}
          y={0}
          onClose={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByText(i18next.t(`editor.tab.${key}`)));
      expect(h.flush).toHaveBeenCalledWith("tree", "a");
      expect(useTreeStore.getState().activeSceneId).toBe("c");
      await act(() => save.resolve());
      expect(ids()).toEqual([["b"], ["c", "d", "a"]]);
      expect(state().splitDirection).toBe(direction);
      expect(useTreeStore.getState().activeSceneId).toBe("a");
    },
  );

  it("Ctrl+Enter の右で開く操作は、保存後に移して場面を同期する", async () => {
    const save = pendingSave("a");
    openEditorDocument(
      {
        target: { kind: "scene", documentId: "a" },
        group: 1,
        mode: "pinned",
        revealEditor: false,
        focusEditor: false,
        syncSceneContext: true,
      },
      defaultEditorNavigationPorts,
    );
    expect(h.flush).toHaveBeenCalledWith("tree", "a");
    expect(ids()).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(useTreeStore.getState().activeSceneId).toBe("c");
    await act(() => save.resolve());
    expect(ids()).toEqual([["b"], ["c", "d", "a"]]);
    expect(useTreeStore.getState().activeSceneId).toBe("a");
  });

  it("右の X は必要なタブだけ保存し、右の前面を左へ戻して場面を同期する", async () => {
    const save = pendingSave("c", "d");
    state().setActiveGroup(1);
    useTreeStore.setState({ activeSceneId: "a" });
    render(<TabBar groupIndex={1} />);
    fireEvent.click(screen.getByTitle(i18next.t("editor.tabBar.closeGroup")));
    expect(h.flush).toHaveBeenCalledWith("tree", "c");
    expect(state().secondaryGroupOpen).toBe(true);
    await act(() => save.resolve());
    expect(h.flush.mock.calls).toEqual([
      ["tree", "c"],
      ["tree", "d"],
    ]);
    expect(ids()).toEqual([["a", "b", "c", "d"], []]);
    expect(state().secondaryGroupOpen).toBe(false);
    expect(useTreeStore.getState().activeSceneId).toBe("c");
  });

  it("右の X の保存に失敗したら分割を保って通知する", async () => {
    const save = pendingSave("c");
    render(<TabBar groupIndex={1} />);
    fireEvent.click(screen.getByTitle(i18next.t("editor.tabBar.closeGroup")));
    expect(h.flush).toHaveBeenCalledWith("tree", "c");
    await act(() => save.reject(new Error("save failed")));
    expect(ids()).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(state().secondaryGroupOpen).toBe(true);
    expect(h.toast).toHaveBeenCalledWith(failureMessage(), expect.anything());
  });
});

describe("文書読込の巻き戻し", () => {
  it("詳細の保存失敗で復元するプレビューが右にあれば、復元先だけに残す", () => {
    watchOpenedTabs();
    useTabStore.setState({
      tabs: [tab("a", { isPreview: true }), tab("b")],
      activeTabId: "b",
    });
    state().openCodexTab("x");
    state().openInSecondaryGroup("a");
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    leaveUnsavedDetail({
      pane: {},
      nodeId: "x",
      groupIndex: 0,
      heldId: null,
      heldPhaseId: null,
    });
    expect(ids()).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "TabGroups",
      expect.anything(),
    );
  });

  it("右の Phase を書き戻す間に対象が左へ移っていても、書き戻した右だけに残す", () => {
    useTabStore.setState({
      secondaryTabs: [
        tab("x", { contentType: "codex", overridePhaseId: "failed" }),
      ],
      secondaryActiveTabId: "x",
    });
    const failedProjection = state().secondaryTabs;
    state().moveTabBetweenGroups("x", 1, 0);
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    handlePreSwitchFlushFailure({
      loadStarted: false,
      currentId: "x",
      previousId: "x",
      groupIndex: 1,
      restorePrimary: vi.fn(),
      restoreSecondary: vi.fn(),
      restoreDocumentProjection: () => {
        useTabStore.setState({
          secondaryTabs: failedProjection.map((tab) => ({
            ...tab,
            overridePhaseId: "previous",
          })),
        });
      },
    });
    expect(ids()).toEqual([["a", "b"], ["x"]]);
    expect(state().secondaryTabs[0].overridePhaseId).toBe("previous");
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "TabGroups",
      expect.anything(),
    );
  });
});
