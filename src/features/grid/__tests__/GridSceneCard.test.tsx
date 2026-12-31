// @vitest-environment happy-dom
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { TreeNodeData } from "@/features/tree/treeStore";
import type { GridDisplaySettings } from "../gridStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const { mockOpenPreview, mockOpenPinned, mockSetActiveScene } = vi.hoisted(
  () => ({
    mockOpenPreview: vi.fn(),
    mockOpenPinned: vi.fn(),
    mockSetActiveScene: vi.fn(),
  }),
);
const { mockEditUnplacedBeat, mockLoadBeatById } = vi.hoisted(() => ({
  mockEditUnplacedBeat: vi.fn(),
  mockLoadBeatById: vi.fn(),
}));
const { mockDeleteNode, mockReadBodies } = vi.hoisted(() => ({
  mockDeleteNode: vi.fn(),
  mockReadBodies: vi.fn(),
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  loadSceneContents: mockReadBodies,
}));
const { mockToastError, mockToastInfo } = vi.hoisted(() => ({
  mockToastError: vi.fn(),
  mockToastInfo: vi.fn(),
}));
const {
  mockAddUnplacedBeat,
  mockPrepareUnplacedBeats,
  mockRefreshBeatRowFirst,
} = vi.hoisted(() => ({
  mockAddUnplacedBeat: vi.fn(),
  mockPrepareUnplacedBeats: vi.fn(),
  mockRefreshBeatRowFirst: vi.fn(),
}));

// --- dnd-kit stubs ---
vi.mock("@dnd-kit/core", () => ({
  useDraggable: vi.fn(() => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    isDragging: false,
  })),
  useDroppable: vi.fn(() => ({ setNodeRef: vi.fn(), isOver: false })),
}));

// --- store stubs ---
vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: vi.fn(() => ({
      openPinned: mockOpenPinned,
      openPreview: mockOpenPreview,
    })),
  },
}));
// 右クリックのメニューは押せる部品に替える（選んだ項目の削除を呼ぶ）。
vi.mock("../GridSceneCardContextMenu", () => ({
  GridSceneCardContextMenu: ({
    children,
    onDelete,
  }: {
    children: React.ReactNode;
    onDelete: () => void;
  }) => (
    <>
      {children}
      <button type="button" onClick={() => onDelete()}>
        試験の削除
      </button>
    </>
  ),
}));
vi.mock("@/features/layout/layoutStore", () => ({
  useLayoutStore: { getState: vi.fn(() => ({ showPanel: vi.fn() })) },
}));
vi.mock("@/features/codex/sceneCodexPinsStore", () => ({
  useSceneCodexPinsStore: vi.fn(
    (
      sel: (s: {
        pinsByScene: Record<string, string[]>;
        loadPinsForScene: () => Promise<void>;
      }) => unknown,
    ) =>
      sel({
        pinsByScene: {},
        loadPinsForScene: vi.fn().mockResolvedValue(undefined),
      }),
  ),
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: vi.fn((sel: (s: { entries: unknown[] }) => unknown) =>
    sel({ entries: [] }),
  ),
}));
vi.mock("sonner", () => ({
  toast: { error: mockToastError, info: mockToastInfo },
}));
vi.mock("@/features/editor/beat/editUnplacedBeatFromGrid", () => ({
  editUnplacedBeatFromGrid: mockEditUnplacedBeat,
  loadBeatTextById: mockLoadBeatById,
}));
vi.mock("@/features/editor/beat/addUnplacedBeatFromGrid", () => ({
  addUnplacedBeatFromGrid: mockAddUnplacedBeat,
  saveUnplacedBeatDraftFromGrid: mockAddUnplacedBeat,
  prepareUnplacedBeatsForGrid: mockPrepareUnplacedBeats,
}));
vi.mock("../beatRowRefresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../beatRowRefresh")>()),
  refreshBeatRowFirst: mockRefreshBeatRowFirst,
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: Object.assign(
    vi.fn(
      (
        sel: (s: {
          pendingRenameId: string | null;
          charCounts: Record<string, number>;
          deleteNode: typeof mockDeleteNode;
        }) => unknown,
      ) =>
        sel({
          pendingRenameId: null,
          charCounts: {},
          deleteNode: mockDeleteNode,
        }),
    ),
    {
      getState: vi.fn(() => ({
        pendingRenameId: null,
        charCounts: {},
        deleteNode: mockDeleteNode,
        setPendingRenameId: vi.fn(),
        setActiveScene: mockSetActiveScene,
      })),
    },
  ),
  useNodeBeatPreview: vi.fn(() => ({ placed: null, unplaced: null })),
}));

import { useDraggable } from "@dnd-kit/core";
import { useTreeStore, useNodeBeatPreview } from "@/features/tree/treeStore";

const mockUseDraggable = vi.mocked(useDraggable);
const mockTreeStore = useTreeStore as unknown as {
  mockImplementation: (
    fn: (
      selector: (s: {
        pendingRenameId: string | null;
        charCounts: Record<string, number>;
      }) => unknown,
    ) => unknown,
  ) => void;
};
const mockUseNodeBeatPreview = vi.mocked(useNodeBeatPreview);

// --- component under test (imported after mocks) ---
import { GridSceneCard } from "../GridSceneCard";
import { useGridStore } from "../gridStore";
import {
  resetGridVirtualEditingForTests,
  useGridVirtualEditingStore,
} from "../gridVirtualEditingStore";
import {
  _resetQuiescenceParticipantsForTests,
  collectQuiescenceParticipantRecovery,
  flushQuiescenceParticipants,
} from "@/application/lifecycle/quiescenceParticipants";

const DEFAULT_DISPLAY: GridDisplaySettings = {
  showSynopsis: true,
  showBeats: true,
  showCodex: true,
  showStatusLabel: true,
  showLabelBar: true,
  showForeshadow: true,
  compactCards: false,
};

function makeScene(overrides: Partial<TreeNodeData> = {}): TreeNodeData {
  return {
    id: "scene-1",
    projectId: "proj-1",
    title: "Test Scene",
    nodeType: "scene",
    parentId: "folder-1",
    sortOrder: "a0",
    synopsis: null,

    intent: null,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetQuiescenceParticipantsForTests();
  resetGridVirtualEditingForTests();
  useGridStore.getState().clearSelection();
  mockLoadBeatById.mockResolvedValue({
    id: "beat-1",
    text: "Beat one",
  });
  mockPrepareUnplacedBeats.mockResolvedValue(undefined);
  // vi.clearAllMocks は once の値を消さないので、前の試験の使われなかった once を先に外す。
  mockRefreshBeatRowFirst.mockReset();
  mockRefreshBeatRowFirst.mockResolvedValue(undefined);
  mockUseNodeBeatPreview.mockReturnValue({ placed: null, unplaced: null });
  mockUseDraggable.mockReturnValue({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    setActivatorNodeRef: vi.fn(),
    isDragging: false,
    transform: null,
    node: { current: null },
    active: null,
    over: null,
    activatorEvent: null,
    activeNodeRect: null,
  } as unknown as ReturnType<typeof useDraggable>);
});

afterEach(() => {
  _resetQuiescenceParticipantsForTests();
  resetGridVirtualEditingForTests();
});

describe("GridSceneCard", () => {
  it("renders scene title", () => {
    render(
      <GridSceneCard
        scene={makeScene({ title: "My Scene" })}
        display={DEFAULT_DISPLAY}
      />,
    );
    expect(screen.getByText("My Scene")).toBeDefined();
  });

  it("shows synopsis when present and showSynopsis=true", () => {
    render(
      <GridSceneCard
        scene={makeScene({ synopsis: "A dark and stormy night" })}
        display={DEFAULT_DISPLAY}
      />,
    );
    expect(screen.getByText("A dark and stormy night")).toBeDefined();
  });

  it("shows 'empty scene' placeholder when showSynopsis=false and no beats", () => {
    render(
      <GridSceneCard
        scene={makeScene({ synopsis: null })}
        display={{ ...DEFAULT_DISPLAY, showSynopsis: false, showBeats: false }}
      />,
    );
    expect(screen.getByText("空のシーン")).toBeDefined();
  });

  it("shows beat bullets when synopsis empty but beats present", () => {
    const preview = JSON.stringify(["Beat one", "Beat two"]);
    mockUseNodeBeatPreview.mockReturnValue({ placed: null, unplaced: preview });
    render(
      <GridSceneCard
        scene={makeScene({ synopsis: null })}
        display={DEFAULT_DISPLAY}
      />,
    );
    expect(screen.getByText("Beat one")).toBeDefined();
    expect(screen.getByText("Beat two")).toBeDefined();
  });

  it("renders without crashing when unplacedBeatPreview is malformed", () => {
    mockUseNodeBeatPreview.mockReturnValue({
      placed: null,
      unplaced: "{{not json{{",
    });
    render(
      <GridSceneCard
        scene={makeScene({ synopsis: null })}
        display={DEFAULT_DISPLAY}
      />,
    );
    // Should fall back gracefully — "空のシーン" if old-format fallback also fails
    // Just assert no crash (render didn't throw)
    expect(document.body).toBeDefined();
  });

  it("shows status label when showStatusLabel=true and status is set", () => {
    render(
      <GridSceneCard
        scene={makeScene({ status: "draft" })}
        display={{ ...DEFAULT_DISPLAY, showStatusLabel: true }}
      />,
    );
    expect(screen.getByText("Draft")).toBeDefined();
  });

  it("hides status label text when showStatusLabel=false (icon-only mode)", () => {
    render(
      <GridSceneCard
        scene={makeScene({ status: "draft" })}
        display={{ ...DEFAULT_DISPLAY, showStatusLabel: false }}
      />,
    );
    // icon-only renders a dot with title="Draft", not visible text
    expect(screen.queryByText("Draft")).toBeNull();
  });

  it("passes disabled=true to useDraggable when editing", () => {
    // Render the card; start editing via double-click on the synopsis area
    const { container } = render(
      <GridSceneCard
        scene={makeScene({ synopsis: "Some text" })}
        display={DEFAULT_DISPLAY}
      />,
    );

    // Find the synopsis text and double-click to enter edit mode
    const synopsisEl = container.querySelector(".cursor-text");
    if (synopsisEl) {
      fireEvent.dblClick(synopsisEl);
    }

    // After editing starts, useDraggable should have been called with disabled=true
    const calls = mockUseDraggable.mock.calls;
    const lastCall = calls[calls.length - 1][0];
    expect(lastCall.disabled).toBe(true);
  });

  it("pins a title draft until explicit cancel", () => {
    render(<GridSceneCard scene={makeScene()} display={DEFAULT_DISPLAY} />);

    fireEvent.doubleClick(screen.getByText("Test Scene"));
    expect(
      useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
    ).toBe(true);

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(
      useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
    ).toBe(false);
  });

  it("pins an existing Beat draft and balances registration on unmount", async () => {
    mockUseNodeBeatPreview.mockReturnValue({
      placed: null,
      unplaced: JSON.stringify(["Beat one"]),
      unplacedBeatIds: ["beat-1"],
    });
    const { unmount } = render(
      <GridSceneCard scene={makeScene()} display={DEFAULT_DISPLAY} />,
    );

    fireEvent.doubleClick(screen.getByText("Beat one"));
    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeDefined();
      expect(
        useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
      ).toBe(true);
    });

    unmount();
    expect(
      useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
    ).toBe(false);
  });

  it("pins the add-Beat textarea until explicit cancel", async () => {
    render(
      <GridSceneCard
        scene={makeScene()}
        display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
      />,
    );

    fireEvent.click(screen.getByText("＋ Beat を追加"));
    await screen.findByRole("textbox");
    expect(
      useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
    ).toBe(true);

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(
      useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
    ).toBe(false);
  });

  it("追加欄は、開く前の一覧の読み直しが済むまで開かない（W10r-2）", async () => {
    let finishRefresh: () => void = () => {};
    mockRefreshBeatRowFirst.mockReturnValueOnce(
      new Promise<undefined>((resolve) => {
        finishRefresh = () => resolve(undefined);
      }),
    );
    render(
      <GridSceneCard
        scene={makeScene()}
        display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
      />,
    );

    fireEvent.click(screen.getByText("＋ Beat を追加"));
    await waitFor(() =>
      expect(mockRefreshBeatRowFirst).toHaveBeenCalledWith("scene-1"),
    );
    expect(mockPrepareUnplacedBeats).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();

    finishRefresh();
    await screen.findByRole("textbox");
    expect(mockPrepareUnplacedBeats).toHaveBeenCalledWith("scene-1");
  });

  it("読み直しが時間切れまで解けなければ、1,000 ms で読み直さずに欄を開く（W10r-2）", async () => {
    vi.useFakeTimers();
    mockRefreshBeatRowFirst.mockReturnValueOnce(
      new Promise<undefined>(() => {}),
    );
    try {
      render(
        <GridSceneCard
          scene={makeScene()}
          display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
        />,
      );

      fireEvent.click(screen.getByText("＋ Beat を追加"));
      // 既定の待ちは 1,000 ms。999 ms では、まだ開かない（境界を固定する）。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(999);
      });
      expect(mockPrepareUnplacedBeats).not.toHaveBeenCalled();
      expect(screen.queryByRole("textbox")).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(mockPrepareUnplacedBeats).toHaveBeenCalledWith("scene-1");
      expect(screen.getByRole("textbox")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("読み直しの間に作業場が替わったら、準備も欄も行わず、次の押下は普通に開く（W10r-2）", async () => {
    let finishRefresh: () => void = () => {};
    mockRefreshBeatRowFirst.mockReturnValueOnce(
      new Promise<undefined>((resolve) => {
        finishRefresh = () => resolve(undefined);
      }),
    );
    setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
    try {
      render(
        <GridSceneCard
          scene={makeScene()}
          display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
        />,
      );

      fireEvent.click(screen.getByText("＋ Beat を追加"));
      await waitFor(() =>
        expect(mockRefreshBeatRowFirst).toHaveBeenCalledWith("scene-1"),
      );

      act(() => {
        setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 2 });
      });
      finishRefresh();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(mockPrepareUnplacedBeats).not.toHaveBeenCalled();
      expect(screen.queryByRole("textbox")).toBeNull();

      fireEvent.click(screen.getByText("＋ Beat を追加"));
      await screen.findByRole("textbox");
      expect(mockPrepareUnplacedBeats).toHaveBeenCalledTimes(1);
    } finally {
      setCurrentWorkspaceIdentity(null);
    }
  });

  it("待ちの間の二度押しは二本目の待ちを作らず、一本目の欄を閉じた後に空の欄を開き直さない（W10r-2）", async () => {
    let finishFirst: () => void = () => {};
    let finishSecond: () => void = () => {};
    mockRefreshBeatRowFirst
      .mockReturnValueOnce(
        new Promise<undefined>((resolve) => {
          finishFirst = () => resolve(undefined);
        }),
      )
      .mockReturnValueOnce(
        new Promise<undefined>((resolve) => {
          finishSecond = () => resolve(undefined);
        }),
      );
    render(
      <GridSceneCard
        scene={makeScene()}
        display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
      />,
    );

    fireEvent.click(screen.getByText("＋ Beat を追加"));
    await waitFor(() =>
      expect(mockRefreshBeatRowFirst).toHaveBeenCalledTimes(1),
    );
    // 待ちの間の二度押し（見た目は変わらないので、押されうる）。
    fireEvent.click(screen.getByText("＋ Beat を追加"));
    // 押しの後に流し切ってから数える。二本目の待ちが作られていれば、ここで 2 回になる。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockRefreshBeatRowFirst).toHaveBeenCalledTimes(1);

    finishFirst();
    const textbox = await screen.findByRole("textbox");
    fireEvent.keyDown(textbox, { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();

    // 二本目の待ちは作られていないので、解けても欄は開かない。
    finishSecond();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(mockPrepareUnplacedBeats).toHaveBeenCalledTimes(1);
  });

  it("取り消された準備中の読込みは、準備の終わりを待たずに編集中の印を外し、次の追加を塞がない（W10r-2）", async () => {
    mockPrepareUnplacedBeats.mockReturnValueOnce(
      new Promise<undefined>(() => {}),
    );
    setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
    try {
      render(
        <GridSceneCard
          scene={makeScene()}
          display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
        />,
      );

      fireEvent.click(screen.getByText("＋ Beat を追加"));
      await waitFor(() =>
        expect(mockPrepareUnplacedBeats).toHaveBeenCalledTimes(1),
      );
      expect(
        useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
      ).toBe(true);

      act(() => {
        setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 2 });
      });
      expect(
        useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
      ).toBe(false);

      fireEvent.click(screen.getByText("＋ Beat を追加"));
      await screen.findByRole("textbox");
    } finally {
      setCurrentWorkspaceIdentity(null);
    }
  });

  it("strict quiescence persists an active add-Beat draft", async () => {
    mockAddUnplacedBeat.mockResolvedValue(undefined);
    render(
      <GridSceneCard
        scene={makeScene()}
        display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
      />,
    );

    fireEvent.click(screen.getByText("＋ Beat を追加"));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, {
      target: { value: "Lifecycle beat" },
    });
    expect(collectQuiescenceParticipantRecovery()).toEqual([
      {
        kind: "grid-add-beat",
        beatId: expect.any(String),
        sceneId: "scene-1",
        text: "Lifecycle beat",
      },
    ]);

    await flushQuiescenceParticipants();

    expect(mockAddUnplacedBeat).toHaveBeenCalledWith(
      "scene-1",
      expect.any(String),
      "Lifecycle beat",
    );
    await waitFor(() =>
      expect(
        useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
      ).toBe(false),
    );
  });

  let Rejected: typeof import("@/features/editor/beat/addUnplacedBeatFromGrid").GridBeatWriteRejected;
  beforeAll(async () => {
    // 書込みの層（addUnplacedBeatFromGrid）は、この試験ではモックなので、実物の例外の型を取り込む。
    // 冷たい import は試験の時間（既定 5 秒）を使うので、準備（beforeAll）で行う。
    ({ GridBeatWriteRejected: Rejected } = await vi.importActual<
      typeof import("@/features/editor/beat/addUnplacedBeatFromGrid")
    >("@/features/editor/beat/addUnplacedBeatFromGrid"));
  });

  it("拒まれた追加は、その場面の拒否の文を出す", async () => {
    mockAddUnplacedBeat.mockRejectedValueOnce(new Rejected("changed"));
    render(
      <GridSceneCard
        scene={makeScene()}
        display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
      />,
    );

    fireEvent.click(screen.getByText("＋ Beat を追加"));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, {
      target: { value: "拒まれる beat" },
    });
    // 拒まれた保存は、ライフサイクルの flush には失敗として伝わる（既存の契約）。文は同時に出る。
    await expect(flushQuiescenceParticipants()).rejects.toThrow(AggregateError);

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "他の窓や別の操作で Beat が変わったか見つからないため、保存しませんでした。シーンを開き直してから、もう一度お試しください。",
        { id: "grid-write-rejected:scene-1", duration: 8000 },
      ),
    );
    // 一回の拒否は一件の文。別の文（info）は出さない。
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  it("IME composition Enter/Escape does not commit or cancel add-Beat", async () => {
    render(
      <GridSceneCard
        scene={makeScene()}
        display={{ ...DEFAULT_DISPLAY, showSynopsis: false }}
      />,
    );
    fireEvent.click(screen.getByText("＋ Beat を追加"));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "変換中Beat" } });

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });

    expect(mockAddUnplacedBeat).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("変換中Beat");
    expect(
      useGridVirtualEditingStore.getState().editingRowIds.has("scene-1"),
    ).toBe(true);

    fireEvent.keyDown(input, { key: "Escape" });
  });

  it("drag handle is present when not editing", () => {
    render(<GridSceneCard scene={makeScene()} display={DEFAULT_DISPLAY} />);
    expect(screen.getByLabelText("ドラッグして移動")).toBeDefined();
  });

  it("dimmed=true → 外側 div に opacity-40 クラスが付く", () => {
    const { container } = render(
      <GridSceneCard
        scene={makeScene()}
        display={DEFAULT_DISPLAY}
        dimmed={true}
      />,
    );
    const inner = (container.firstChild as HTMLElement)
      .firstChild as HTMLElement;
    expect(inner.className).toContain("opacity-40");
  });

  it("dimmed=false → opacity-40 クラスが付かない（isDragging=false 時）", () => {
    const { container } = render(
      <GridSceneCard
        scene={makeScene()}
        display={DEFAULT_DISPLAY}
        dimmed={false}
      />,
    );
    const inner = (container.firstChild as HTMLElement)
      .firstChild as HTMLElement;
    expect(inner.className).not.toContain("opacity-40");
  });

  it("charCounts のリアルタイム値をストアから取得して表示する", () => {
    mockTreeStore.mockImplementation((sel) =>
      sel({ pendingRenameId: null, charCounts: { "scene-1": 9999 } }),
    );
    render(
      <GridSceneCard
        scene={makeScene({ charCount: 0 })}
        display={DEFAULT_DISPLAY}
      />,
    );
    expect(screen.getByText("9,999 字")).toBeDefined();
  });

  describe("keyboard & ARIA (a11y)", () => {
    function renderCard(overrides: Partial<TreeNodeData> = {}) {
      render(
        <GridSceneCard
          scene={makeScene(overrides)}
          display={DEFAULT_DISPLAY}
        />,
      );
      return screen.getByRole("group", { name: "Test Scene" });
    }

    it("カードは role=group + aria-label=タイトル + tabIndex=0（nested-interactive 回避）", () => {
      const card = renderCard();
      expect(card.getAttribute("tabindex")).toBe("0");
      expect(card.getAttribute("aria-selected")).toBeNull();
      expect(card.getAttribute("role")).not.toBe("option");
    });

    it("選択状態は aria-current='true' で表現される", () => {
      const card = renderCard();
      expect(card.getAttribute("aria-current")).toBeNull();
      act(() => useGridStore.getState().selectOnly("scene-1"));
      expect(card.getAttribute("aria-current")).toBe("true");
    });

    it("Enter キーで選択 + プレビューが開く", () => {
      const card = renderCard();
      fireEvent.keyDown(card, { key: "Enter" });
      expect(useGridStore.getState().selectedSceneIds.has("scene-1")).toBe(
        true,
      );
      expect(mockOpenPreview).toHaveBeenCalledWith("scene-1");
      expect(mockSetActiveScene).toHaveBeenCalledWith("scene-1");
    });

    it("Space キーでも選択できる", () => {
      const card = renderCard();
      fireEvent.keyDown(card, { key: " " });
      expect(useGridStore.getState().selectedSceneIds.has("scene-1")).toBe(
        true,
      );
    });

    it("Ctrl+Enter は選択をトグルする（プレビューは開かない）", () => {
      const card = renderCard();
      fireEvent.keyDown(card, { key: "Enter", ctrlKey: true });
      expect(useGridStore.getState().selectedSceneIds.has("scene-1")).toBe(
        true,
      );
      fireEvent.keyDown(card, { key: "Enter", ctrlKey: true });
      expect(useGridStore.getState().selectedSceneIds.has("scene-1")).toBe(
        false,
      );
      expect(mockOpenPreview).not.toHaveBeenCalled();
    });

    it("nested interactive 要素（ドラッグハンドル）からの keydown では発火しない", () => {
      renderCard();
      const handle = screen.getByLabelText("ドラッグして移動");
      fireEvent.keyDown(handle, { key: "Enter" });
      expect(useGridStore.getState().selectedSceneIds.size).toBe(0);
      expect(mockOpenPreview).not.toHaveBeenCalled();
    });

    it("カードとドラッグハンドルに focus-visible スタイルがある", () => {
      const card = renderCard();
      expect(card.className).toContain("focus-visible:ring-2");
      const handle = screen.getByLabelText("ドラッグして移動");
      expect(handle.className).toContain("focus-visible:opacity-100");
      expect(handle.className).toContain("group-focus-within:opacity-100");
      expect(handle.className).toContain("focus-visible:ring-1");
    });

    it("エディタで開くボタンはキーボードフォーカス時にも表示される", () => {
      renderCard();
      const btn = screen.getByTestId("grid-card-open-editor-btn");
      expect(btn.className).toContain("group-focus-within:opacity-100");
      expect(btn.className).toContain("focus-visible:opacity-100");
    });
  });
});

describe("GridSceneCard single delete keeps the selection unless the scene was deleted", () => {
  beforeEach(() => {
    mockDeleteNode.mockReset();
    mockReadBodies.mockResolvedValue(new Map([["scene-1", ""]]));
    // 木の店の読み（選択の関数）を、この試験の削除の関数で作り直す。
    vi.mocked(useTreeStore).mockImplementation(((
      sel: (state: unknown) => unknown,
    ) =>
      sel({
        pendingRenameId: null,
        charCounts: {},
        deleteNode: mockDeleteNode,
      })) as never);
    useGridStore.getState().clearSelection();
  });

  it("routes a single zero-count scene to the panel for the body check", () => {
    mockDeleteNode.mockResolvedValue(false);
    const onRequestDeleteConfirm = vi.fn();
    render(
      <GridSceneCard
        scene={makeScene({ charCount: 0 })}
        display={DEFAULT_DISPLAY}
        onRequestDeleteConfirm={onRequestDeleteConfirm}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "試験の削除" }));
    expect(onRequestDeleteConfirm).toHaveBeenCalledExactlyOnceWith(["scene-1"]);
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it("does not bypass confirmation without a panel when the body cannot be read", async () => {
    mockDeleteNode.mockResolvedValue(true);
    mockReadBodies.mockRejectedValue(new Error("read failed"));
    render(<GridSceneCard scene={makeScene()} display={DEFAULT_DISPLAY} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "試験の削除" }));
    });
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it("requests confirmation for a scene with placed beats only", () => {
    mockUseNodeBeatPreview.mockReturnValue({
      placed: '["配置済み"]',
      unplaced: null,
    });
    const onRequestDeleteConfirm = vi.fn();
    render(
      <GridSceneCard
        scene={makeScene({ charCount: 0, synopsis: null })}
        display={DEFAULT_DISPLAY}
        onRequestDeleteConfirm={onRequestDeleteConfirm}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "試験の削除" }));
    expect(onRequestDeleteConfirm).toHaveBeenCalledWith(["scene-1"]);
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it("keeps the selection when the delete did not happen", async () => {
    mockDeleteNode.mockResolvedValue(false);
    render(
      <GridSceneCard
        scene={makeScene({ charCount: 0, synopsis: null })}
        display={DEFAULT_DISPLAY}
      />,
    );
    act(() => useGridStore.getState().selectOnly("scene-1"));
    fireEvent.click(screen.getByRole("button", { name: "試験の削除" }));
    await waitFor(() => expect(mockDeleteNode).toHaveBeenCalledWith("scene-1"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useGridStore.getState().selectedSceneIds.has("scene-1")).toBe(true);
  });

  it("clears the selection once the scene was deleted", async () => {
    mockDeleteNode.mockResolvedValue(true);
    render(
      <GridSceneCard
        scene={makeScene({ charCount: 0, synopsis: null })}
        display={DEFAULT_DISPLAY}
      />,
    );
    act(() => useGridStore.getState().selectOnly("scene-1"));
    fireEvent.click(screen.getByRole("button", { name: "試験の削除" }));
    await waitFor(() =>
      expect(useGridStore.getState().selectedSceneIds.size).toBe(0),
    );
  });
});
