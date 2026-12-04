// @vitest-environment happy-dom
// 面と分割の端へのタブの drop が、保存を待つ口を通ること。
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ move: vi.fn() }));
vi.mock("@/features/editor/moveTabAfterSave", () => ({
  moveTabAfterSave: h.move,
}));
vi.mock("@/features/editor/Breadcrumb", () => ({ Breadcrumb: () => null }));
vi.mock("@/features/editor/TabBar", () => ({
  TabBar: () => null,
  DRAG_DATA_KEY: "application/grimodex-tab",
  DRAG_GROUP_KEY: (group: number) => `application/grimodex-tab-g${group}`,
}));
vi.mock("@/features/editor/SceneMetaChipRow", () => ({
  SceneMetaChipRow: () => null,
}));
vi.mock("@/features/editor/EditorPane", () => ({ EditorPane: () => null }));
vi.mock("@/features/editor/LinearEditorView", () => ({
  LinearEditorView: () => null,
}));
vi.mock("@/features/revision/RevisionHistoryModal", () => ({
  RevisionHistoryModal: () => null,
}));
vi.mock("@/features/editor/AsciiSplash", () => ({ AsciiSplash: () => null }));
vi.mock("@/application/editor/openEditorDocument", () => ({
  openEditorDocument: vi.fn(),
}));
vi.mock("@/features/editor/editorNavigationPorts", () => ({
  defaultEditorNavigationPorts: {},
}));

import { useCursorSettingsStore } from "@/features/editor/cursorSettingsStore";
import { useTabStore } from "@/features/editor/tabStore";
import { SceneEditor } from "./SceneEditor";

const tab = (nodeId: string) => ({
  nodeId,
  contentType: "codex" as const,
  isPreview: false,
});
const dataTransfer = {
  getData: () => JSON.stringify({ nodeId: "a", groupIndex: 0 }),
  types: [],
};
const dropZones = (root: ParentNode) =>
  Array.from(root.querySelectorAll("div.absolute.z-20, div.absolute.z-30"));

function show(secondaryOpen: boolean) {
  useCursorSettingsStore.setState({ zenMode: false });
  useTabStore.setState({
    tabs: [tab("a")],
    activeTabId: "a",
    secondaryTabs: secondaryOpen ? [tab("c")] : [],
    secondaryActiveTabId: secondaryOpen ? "c" : null,
    secondaryGroupOpen: secondaryOpen,
    activeGroupIndex: 0,
    splitDirection: "right",
    isLinearMode: false,
    isDraggingTab: true,
    tabStateHydrated: true,
  });
  return render(<SceneEditor />);
}

beforeEach(() => h.move.mockClear());
afterEach(cleanup);

describe("SceneEditor のタブの drop", () => {
  it("もう片方の面", () => {
    const { container } = show(true);
    const zones = dropZones(
      container.querySelector('[data-editor-group="1"]')!,
    );
    expect(zones).toHaveLength(1);
    fireEvent.drop(zones[0], { dataTransfer });
    expect(h.move).toHaveBeenCalledExactlyOnceWith(
      { nodeId: "a", fromGroup: 0, toGroup: 1 },
      expect.any(Function),
    );
  });

  it("分割の端（右と下）", () => {
    const { container } = show(false);
    const zones = dropZones(
      container.querySelector('[data-editor-group="0"]')!,
    );
    expect(zones).toHaveLength(2);
    for (const zone of zones) fireEvent.drop(zone, { dataTransfer });
    expect(h.move.mock.calls.map(([move]) => move)).toEqual(
      ["right", "below"].map((createDirection) => ({
        nodeId: "a",
        fromGroup: 0,
        toGroup: 1,
        createDirection,
      })),
    );
  });
});
