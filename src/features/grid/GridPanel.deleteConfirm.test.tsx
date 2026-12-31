// @vitest-environment happy-dom
/**
 * グリッドの画面の削除の確認（自前の overlay）の試験。
 * 画面の子部品と、配置・ドラッグの hook は単純な部品に替える。選択・件数・確定・overlay の処理は本物。
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import i18n from "@/lib/i18n";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

vi.mock("motion/react", () => ({ useIsPresent: () => true }));
vi.mock("@dnd-kit/core", () => ({
  DndContext: ({ children }: { children: ReactNode }) => <>{children}</>,
  DragOverlay: () => null,
  PointerSensor: class {},
  KeyboardSensor: class {},
  useSensor: () => ({}),
  useSensors: () => [],
  MeasuringStrategy: { Always: "always", WhileDragging: "whileDragging" },
  closestCenter: () => [],
  pointerWithin: () => [],
}));
vi.mock("@/lib/perfLog", () => ({ recordMark: () => undefined }));
vi.mock("@/features/codex/useEnsureCodexTypeColors", () => ({
  useEnsureCodexTypeColors: () => undefined,
}));
vi.mock("@/features/codex/sceneCodexPinsStore", () => ({
  useSceneCodexPinsStore: (sel: (s: { pinsByScene: object }) => unknown) =>
    sel({ pinsByScene: {} }),
}));
vi.mock("@/features/labels/ManageLabelsDialog", () => ({
  ManageLabelsDialog: () => null,
}));
vi.mock("./beatRowRefresh", () => ({
  BeatRowRevision: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("./beatRowReceiver", () => ({ useBeatRowReceiver: () => undefined }));
vi.mock("./useGridPanelLifecycle", () => ({
  useGridPanelLifecycle: () => undefined,
}));
vi.mock("./useGridCardVisibility", () => ({
  useGridCardVisibility: () => ({}),
}));
vi.mock("./useGridDragController", () => ({
  useGridDragController: () => ({
    activeDragNode: null,
    activeDragIsMultiSelect: false,
    dropIndicator: null,
    columnDropIndicator: null,
    axisLockOffsets: {},
    columnAxisLockOffsets: {},
    axisLockActive: false,
    columnAxisLockActive: false,
  }),
}));
vi.mock("./gridSelectors", async () => {
  const { useTreeStore } = await import("@/features/tree/treeStore");
  return {
    useGridDerivedData: () => {
      const nodes = useTreeStore.getState().nodes;
      return {
        nodeById: new Map(nodes.map((n) => [n.id, n])),
        chapters: [],
        looseScenes: [],
        orderedColumns: [],
        totalChapters: 0,
        totalScenes: nodes.length,
        flatOrder: nodes.map((n) => n.id),
        nestedFolderIds: new Set(),
        orderedScenes: [],
        allDisplayedScenes: [],
      };
    },
  };
});
// 子部品は描かない。選択の削除の操作だけ、画面の処理（handleDeleteScenes）へつなぐ。
vi.mock("./GridSelectionToolbar", () => ({
  GridSelectionToolbar: ({ onDelete }: { onDelete: () => void }) => (
    <button type="button" onClick={onDelete}>
      選択の削除
    </button>
  ),
}));
vi.mock("./GridHeader", () => ({ GridHeader: () => null }));
vi.mock("./GridDisplayToolbar", () => ({ GridDisplayToolbar: () => null }));
vi.mock("./GridContainerOutline", () => ({ GridContainerOutline: () => null }));
vi.mock("./GridColumn", () => ({ GridColumn: () => null }));
vi.mock("./GridContainerSceneColumn", () => ({
  GridContainerSceneColumn: () => null,
}));
vi.mock("./GridLooseColumn", () => ({ GridLooseColumn: () => null }));
vi.mock("./GridStatusBar", () => ({ GridStatusBar: () => null }));
vi.mock("./StructureTemplatePicker", () => ({
  StructureTemplatePicker: () => null,
}));

// 木の店（削除の関数だけ、この試験で置き換える）。
vi.mock("@/features/tree/api", () => ({
  listNodes: vi.fn().mockResolvedValue([]),
  createNode: vi.fn(),
  updateNode: vi.fn(),
  deleteNode: vi.fn(),
  treeWriteReceipt: vi.fn((result: unknown) => result),
  historyWriteContext: vi.fn(),
  loadSceneContent: vi.fn().mockResolvedValue(""),
  loadSceneContents: vi.fn(),
  loadTreeNodeRestoreSnapshot: vi.fn().mockResolvedValue(null),
  findNodeIdBySourceUri: vi.fn().mockResolvedValue(null),
  saveSceneContent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/features/attribution/api", () => ({
  loadBatchAiRatio: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: Object.assign(
    (selector: (s: { getBoolean: () => boolean }) => boolean) =>
      selector({ getBoolean: () => false }),
    { getState: () => ({ getBoolean: () => false }) },
  ),
}));

import { loadSceneContents } from "@/features/tree/api";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import { useTreeStore } from "@/features/tree/treeStore";
import { useGridStore } from "./gridStore";
import { GridPanel } from "./GridPanel";

const originalDeleteNodes = useTreeStore.getState().deleteNodes;
let deleteNodesSpy: ReturnType<typeof vi.fn>;

const SCENE_1 = {
  id: "grid-s1",
  projectId: "proj-grid",
  parentId: null,
  nodeType: "scene",
  title: "一",
  sortOrder: "a0",
  synopsis: null,
  charCount: 5,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const SCENE_2 = { ...SCENE_1, id: "grid-s2", title: "二" };

function setNodes() {
  useTreeStore.setState({
    projectId: "proj-grid",
    nodes: [SCENE_1, SCENE_2] as never,
    charCounts: {},
    nodePreviews: {},
    deleteNodes: deleteNodesSpy as never,
  });
}

beforeEach(async () => {
  await i18n.changeLanguage("ja");
  vi.mocked(loadSceneContents)
    .mockReset()
    .mockResolvedValue(
      new Map([
        [SCENE_1.id, ""],
        [SCENE_2.id, ""],
      ]),
    );
  listEventsMock.mockReset();
  listEventsMock.mockResolvedValue([
    { id: "e1", authorRevealSceneId: SCENE_1.id, revealSceneId: null },
  ]);
  deleteNodesSpy = vi.fn(async () => true);
  useGridStore.setState({
    selectedSceneIds: new Set([SCENE_1.id, SCENE_2.id]),
  } as never);
  setNodes();
});

afterEach(() => {
  useTreeStore.setState({ deleteNodes: originalDeleteNodes });
});

async function openOverlayForTwoScenes() {
  render(<GridPanel isActive />);
  fireEvent.click(screen.getByRole("button", { name: "選択の削除" }));
  // 件数を数えてから開くので、確認は非同期に現れる。
  const dialog = await screen.findByText("削除の確認");
  return dialog.closest("[data-blocking-confirm]") as HTMLElement;
}

describe("GridPanel delete confirm (selected scenes with content)", () => {
  it("shows the count line and confirms through the token with the project", async () => {
    const overlay = await openOverlayForTwoScenes();
    expect(within(overlay).getByText(/2件のシーン/)).toBeInTheDocument();
    expect(within(overlay).getByText(/1 件あります/)).toBeInTheDocument();
    expect(overlay).toHaveAttribute("data-blocking-confirm", "data-delete");

    fireEvent.click(within(overlay).getByRole("button", { name: "削除する" }));
    await waitFor(() => expect(deleteNodesSpy).toHaveBeenCalledTimes(1));
    expect(deleteNodesSpy).toHaveBeenCalledWith([SCENE_1.id, SCENE_2.id], {
      confirmed: CONFIRMED_IN_EXISTING_DIALOG,
      projectId: "proj-grid",
    });
  });

  it("confirms deletion when the only scene content is a placed frame", async () => {
    useTreeStore.setState({
      charCounts: { [SCENE_1.id]: 0, [SCENE_2.id]: 0 },
      nodePreviews: {
        [SCENE_1.id]: { placed: '["Frame text"]', unplaced: null },
      },
    });
    const overlay = await openOverlayForTwoScenes();
    expect(overlay).toHaveAttribute("data-blocking-confirm", "data-delete");
    expect(deleteNodesSpy).not.toHaveBeenCalled();
  });

  it("keeps the selection when the delete did not happen", async () => {
    deleteNodesSpy.mockResolvedValueOnce(false);
    const overlay = await openOverlayForTwoScenes();
    fireEvent.click(within(overlay).getByRole("button", { name: "削除する" }));
    await waitFor(() => expect(deleteNodesSpy).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useGridStore.getState().selectedSceneIds.size).toBe(2);
  });

  it("clears the selection once the delete happened", async () => {
    const overlay = await openOverlayForTwoScenes();
    fireEvent.click(within(overlay).getByRole("button", { name: "削除する" }));
    await waitFor(() =>
      expect(useGridStore.getState().selectedSceneIds.size).toBe(0),
    );
  });

  it("closes the overlay and removes its blocking mark when the panel is hidden", async () => {
    const { rerender } = render(<GridPanel isActive />);
    fireEvent.click(screen.getByRole("button", { name: "選択の削除" }));
    await screen.findByText("削除の確認");
    expect(document.querySelector("[data-blocking-confirm]")).not.toBeNull();

    rerender(<GridPanel isActive={false} />);
    await waitFor(() =>
      expect(document.querySelector("[data-blocking-confirm]")).toBeNull(),
    );
    expect(screen.queryByText("削除の確認")).toBeNull();
    expect(deleteNodesSpy).not.toHaveBeenCalled();
  });

  it("closes the overlay when the project changes", async () => {
    render(<GridPanel isActive />);
    fireEvent.click(screen.getByRole("button", { name: "選択の削除" }));
    await screen.findByText("削除の確認");

    act(() => {
      useTreeStore.setState({ projectId: "proj-other" });
    });
    await waitFor(() =>
      expect(document.querySelector("[data-blocking-confirm]")).toBeNull(),
    );
    expect(deleteNodesSpy).not.toHaveBeenCalled();
  });
});

describe("GridPanel deletion of scenes saved with a zero count", () => {
  beforeEach(() => {
    useTreeStore.setState({
      nodes: [SCENE_1, SCENE_2].map((n) => ({ ...n, charCount: 0 })) as never,
      charCounts: { [SCENE_1.id]: 0, [SCENE_2.id]: 0 },
    });
  });

  it("checks the selection in one batch and confirms a ruby-only scene", async () => {
    const ruby = { type: "ruby", attrs: { base: "橋", annotation: "はし" } };
    const body = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [ruby] }],
    });
    vi.mocked(loadSceneContents).mockResolvedValue(
      new Map([
        [SCENE_1.id, body],
        [SCENE_2.id, ""],
      ]),
    );
    const overlay = await openOverlayForTwoScenes();
    expect(loadSceneContents).toHaveBeenCalledExactlyOnceWith([
      SCENE_1.id,
      SCENE_2.id,
    ]);
    expect(within(overlay).getByText(/1件のシーン/)).toBeInTheDocument();
    expect(within(overlay).getByText(/1 件あります/)).toBeInTheDocument();
    expect(deleteNodesSpy).not.toHaveBeenCalled();
    fireEvent.click(within(overlay).getByRole("button", { name: "削除する" }));
    expect(deleteNodesSpy).toHaveBeenCalledTimes(1);
  });

  it("confirms if the batch could not be read", async () => {
    vi.mocked(loadSceneContents).mockRejectedValue(new Error("read failed"));
    await openOverlayForTwoScenes();
    expect(deleteNodesSpy).not.toHaveBeenCalled();
  });

  it("deletes an empty selection only once when pressed twice during the read", async () => {
    vi.mocked(loadSceneContents).mockResolvedValue(
      new Map([
        [SCENE_1.id, ""],
        [SCENE_2.id, "{}"],
      ]),
    );
    render(<GridPanel isActive />);
    const button = screen.getByRole("button", { name: "選択の削除" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(deleteNodesSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(deleteNodesSpy).toHaveBeenCalledTimes(1));
    expect(loadSceneContents).toHaveBeenCalledTimes(1);
    expect(deleteNodesSpy).toHaveBeenCalledExactlyOnceWith([
      SCENE_1.id,
      SCENE_2.id,
    ]);
    expect(screen.queryByText("削除の確認")).toBeNull();
  });

  it("does not delete from a hidden panel after the read", async () => {
    let finish!: (value: Map<string, string>) => void;
    vi.mocked(loadSceneContents).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(<GridPanel isActive />);
    fireEvent.click(screen.getByRole("button", { name: "選択の削除" }));
    rerender(<GridPanel isActive={false} />);
    await act(async () =>
      finish(
        new Map([
          [SCENE_1.id, ""],
          [SCENE_2.id, ""],
        ]),
      ),
    );
    expect(deleteNodesSpy).not.toHaveBeenCalled();
  });
});

describe("GridPanel delete confirm and a stale count", () => {
  it("a late count from an earlier request does not replace the newer one", async () => {
    let finishFirst: (value: unknown[]) => void = () => {};
    listEventsMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
      )
      .mockResolvedValueOnce([
        { id: "e1", authorRevealSceneId: SCENE_1.id, revealSceneId: null },
        { id: "e2", authorRevealSceneId: SCENE_1.id, revealSceneId: null },
      ]);
    render(<GridPanel isActive />);
    // 一度目（二件）は年表を読んでいる間のまま、選択を一件にして二度目を要求する。
    fireEvent.click(screen.getByRole("button", { name: "選択の削除" }));
    await waitFor(() => expect(listEventsMock).toHaveBeenCalledTimes(1));
    act(() => {
      useGridStore.setState({
        selectedSceneIds: new Set([SCENE_1.id]),
      } as never);
    });
    fireEvent.click(screen.getByRole("button", { name: "選択の削除" }));
    expect(await screen.findByText(/2 件あります/)).toBeInTheDocument();

    // 一度目の古い応答（件数 1）は、後から届いても反映しない。
    await act(async () => {
      finishFirst([
        { id: "e0", authorRevealSceneId: SCENE_1.id, revealSceneId: null },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText(/2 件あります/)).toBeInTheDocument();
    expect(screen.queryByText(/1 件あります/)).toBeNull();
  });
});

describe("GridPanel delete confirm after the panel is shown again", () => {
  it("stays closed, with no blocking mark, when the panel is hidden and shown again", async () => {
    const { rerender } = render(<GridPanel isActive />);
    fireEvent.click(screen.getByRole("button", { name: "選択の削除" }));
    await screen.findByText("削除の確認");

    rerender(<GridPanel isActive={false} />);
    rerender(<GridPanel isActive />);
    expect(screen.queryByText("削除の確認")).toBeNull();
    expect(document.querySelector("[data-blocking-confirm]")).toBeNull();
    expect(deleteNodesSpy).not.toHaveBeenCalled();
  });
});
