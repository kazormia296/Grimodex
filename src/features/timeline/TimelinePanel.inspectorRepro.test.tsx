// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import { TimelinePanel } from "./TimelinePanel";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTimelineStore } from "./timelineStore";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn(), isTauri: () => false }));

const mkScene = (id: string, so: string, title: string) => ({
  id,
  projectId: "p1",
  parentId: null,
  nodeType: "scene" as const,
  title,
  synopsis: null,
  intent: null,
  sortOrder: so,
  status: "draft",
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
});
const sceneNodes = [
  mkScene("s1", "a0", "Scene 1"),
  mkScene("s2", "a1", "Scene 2"),
  mkScene("s3", "a2", "Scene 3"),
  mkScene("s4", "a3", "Scene 4"),
  mkScene("s5", "a4", "Scene 5"),
];

vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: Object.assign(
    vi.fn((sel: (s: unknown) => unknown) =>
      sel({
        openPinned: vi.fn(),
        openInSecondaryGroup: vi.fn(),
        openPreview: vi.fn(),
      }),
    ),
    { getState: () => ({ openPinned: vi.fn() }) },
  ),
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: vi.fn((sel: (s: unknown) => unknown) =>
    sel({
      nodes: sceneNodes,
      setActiveScene: vi.fn(),
      updateStoryTime: vi.fn(),
      deleteNode: vi.fn(),
    }),
  ),
}));

vi.mock("@/features/layout/layoutStore", () => ({
  useLayoutStore: Object.assign(
    vi.fn((sel: (s: unknown) => unknown) => sel({ showPanel: vi.fn() })),
    { getState: () => ({ showPanel: vi.fn() }) },
  ),
}));

vi.mock("@/features/codex/phaseResolver", () => ({
  computeGlobalSceneOrder: vi.fn(() => new Map()),
}));
vi.mock("@/features/codex/phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: vi.fn((sel: (s: unknown) => unknown) =>
    sel({ phasesByEntry: {} }),
  ),
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: vi.fn((sel: (s: unknown) => unknown) => sel({ entries: [] })),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

describe("TimelinePanel inspector repro (Phase B)", () => {
  beforeEach(() => {
    useTimelineStore.setState({
      axisMode: "reading",
      spacingMode: "uniform",
      zoom: 1,
      scrollOffset: 0,
      selectedNodeIds: [],
      inspectorOpen: true,
      showThreads: true,
      selectedPlotThreadId: "t1",
      selectedPlotLinkId: null,
      pendingEditNodeId: null,
      display: {
        showTitles: true,
        showChapterNumbers: true,
        showPhasePins: false,
        showThreadGaps: false,
        showStructureAnalysis: false,
      },
    });
    const th = (
      id: string,
      so: string,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      projectId: "p1",
      name: id,
      color: null,
      description: null,
      sortOrder: so,
      startNodeId: null,
      endNodeId: null,
      version: 0,
      createdAt: "",
      updatedAt: "",
      ...extra,
    });
    const lk = (id: string, threadId: string, nodeId: string) => ({
      id,
      threadId,
      nodeId,
      phaseType: "introduce" as const,
      note: null,
      sortOrder: null,
      semanticKey: "",
      version: 0,
      createdAt: "",
      updatedAt: "",
    });
    usePlotThreadStore.setState({
      plansReadable: true,
      plans: ["p1", "p2", "p3"].map((id, i) => ({
        id,
        threadId: "t1",
        note: `案${i}`,
        sortOrder: `a${i}`,
        phaseType: i === 0 ? null : "turn",
        afterNodeId: i === 2 ? "s1" : null,
        version: 0,
        createdAt: "",
        updatedAt: "",
      })),
      addPlan: vi.fn().mockResolvedValue(undefined),
      updatePlan: vi.fn().mockResolvedValue(undefined),
      deletePlan: vi.fn().mockResolvedValue(undefined),
      deleteThread: vi.fn().mockResolvedValue(undefined),
      // a,b は s1..s3 で並走 → 束ね。c は a から分岐＋自走終端。d は override 付き。
      threads: [
        th("t1", "a0", { name: "復讐の糸" }),
        th("b", "a1"),
        th("c", "a2"),
        th("d", "a3", { startNodeId: "s1", endNodeId: "s5" }),
      ],
      links: [
        lk("la1", "t1", "s1"),
        lk("la2", "t1", "s2"),
        lk("la3", "t1", "s3"),
        lk("lb1", "b", "s1"),
        lk("lb2", "b", "s2"),
        lk("lb3", "b", "s3"),
        lk("lc1", "c", "s3"),
        lk("lc2", "c", "s5"),
        lk("ld1", "d", "s3"),
      ],
      branches: [
        {
          id: "br1",
          projectId: "p1",
          fromThreadId: "t1",
          toThreadId: "c",
          atNodeId: "s3",
          kind: "branch" as const,
          semanticKey: "",
          version: 0,
          createdAt: "",
          updatedAt: "",
        },
      ],
      loading: false,
    });
  });

  const firstPlan = () =>
    screen.getByRole("button", { name: /復讐の糸.*予定.*未定.*案0/ });

  it("筋ごとに空の棚と3件の予定（位置付きも含む）を表示し、未定のメモと段階を直せる", async () => {
    useTimelineStore.setState({ inspectorOpen: false });
    render(<TimelinePanel />);
    expect(screen.getAllByText("予定はまだありません")).toHaveLength(3);
    expect(
      screen.getAllByRole("button", { name: /復讐の糸.*予定.*案/ }),
    ).toHaveLength(3);
    fireEvent.click(firstPlan());
    expect(firstPlan()).toHaveAttribute("aria-pressed", "true");
    const inspector = within(screen.getByTestId("plot-marker-inspector"));
    expect(inspector.getByText("予定")).toBeTruthy();
    const phase = inspector.getByRole("combobox", { name: "段階" });
    expect(phase).toHaveValue("");
    expect(within(phase).getAllByRole("option")).toHaveLength(6);
    const note = inspector.getByRole("textbox", { name: "メモ" });
    expect(note).toHaveValue("案0");
    fireEvent.change(note, { target: { value: "追記" } });
    fireEvent.blur(note);
    const { updatePlan } = usePlotThreadStore.getState();
    await waitFor(() =>
      expect(updatePlan).toHaveBeenCalledWith("p1", { note: "追記" }),
    );
    fireEvent.change(phase, { target: { value: "turn" } });
    await waitFor(() =>
      expect(updatePlan).toHaveBeenCalledWith("p1", { phaseType: "turn" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /予定.*案2/ }));
    fireEvent.change(inspector.getByRole("combobox"), {
      target: { value: "" },
    });
    await waitFor(() =>
      expect(updatePlan).toHaveBeenCalledWith("p3", { phaseType: null }),
    );
  });

  it("＋とレーンの右クリックで末尾に位置なし・未定の予定を追加し、失敗を通知する", async () => {
    const { addPlan } = usePlotThreadStore.getState();
    render(<TimelinePanel />);
    fireEvent.click(screen.getAllByRole("button", { name: "予定を追加" })[0]);
    expect(addPlan).toHaveBeenCalledWith("t1", {
      note: "",
      phaseType: null,
      sortOrder: "a3",
    });
    vi.mocked(addPlan).mockRejectedValueOnce(new Error("refused"));
    fireEvent.contextMenu(screen.getByTestId("plot-lane-hit-b"));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "予定を追加" }),
    );
    expect(addPlan).toHaveBeenLastCalledWith("b", {
      note: "",
      phaseType: null,
      sortOrder: "a0",
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("予定の保存に失敗しました"),
    );
  });

  it("マーカーと予定をキーで選択し、予定の削除はボタンでもDeleteでも確認する", async () => {
    render(<TimelinePanel />);
    const marker = screen.getAllByRole("button", {
      name: /復讐の糸.*マーカー.*セットアップ/,
      pressed: false,
    })[0];
    fireEvent.keyDown(marker, { key: "Enter" });
    expect(marker).toHaveAttribute("aria-pressed", "true");
    const panel = screen.getByTestId("timeline-panel");
    fireEvent.keyDown(panel, { key: "ArrowRight" });
    fireEvent.keyDown(panel, { key: "ArrowRight" });
    fireEvent.keyDown(panel, { key: "ArrowRight" });
    expect(firstPlan()).toHaveAttribute("aria-pressed", "true");
    expect(marker).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "予定を削除" }));
    const { deletePlan, deleteThread } = usePlotThreadStore.getState();
    fireEvent.click(screen.getByText("キャンセル"));
    expect(deletePlan).not.toHaveBeenCalled();
    panel.focus();
    fireEvent.keyDown(panel, { key: "ArrowRight" });
    expect(screen.getByRole("button", { name: /予定.*案1/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.keyDown(panel, { key: "Delete" });
    expect(screen.getByText("予定の削除")).toBeTruthy();
    fireEvent.click(screen.getByText("削除する"));
    await waitFor(() => expect(deletePlan).toHaveBeenCalledWith("p2"));
    expect(deleteThread).not.toHaveBeenCalled();
  });

  it("動きを減らす設定では追加した予定もマーカーも拡大しない", () => {
    const { cache } = useSettingsStore.getState();
    useSettingsStore.setState({
      cache: { ...cache, "display.reduceMotion": "true" },
    });
    try {
      const { plans, links } = usePlotThreadStore.getState();
      usePlotThreadStore.setState({ plans: [], links: [] });
      const { container } = render(<TimelinePanel />);
      act(() => usePlotThreadStore.setState({ plans, links }));
      expect(firstPlan().querySelector("svg")).toBeTruthy();
      expect(screen.getByTestId("plot-marker-la1")).toBeTruthy();
      expect(container.querySelector(".plot-marker-in")).toBeNull();
    } finally {
      act(() => useSettingsStore.setState({ cache }));
    }
  });

  it("メモの保存が終わるまでは段階を古いメモで上書きしない", async () => {
    const { updatePlan } = usePlotThreadStore.getState();
    let finish!: () => void;
    vi.mocked(updatePlan).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render(<TimelinePanel />);
    fireEvent.click(firstPlan());
    const note = screen.getByRole("textbox", { name: "メモ" });
    fireEvent.change(note, { target: { value: "改稿" } });
    fireEvent.blur(note);
    await waitFor(() => expect(updatePlan).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("段階"), {
      target: { value: "resolve" },
    });
    expect(updatePlan).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() =>
      expect(updatePlan).toHaveBeenLastCalledWith("p1", {
        phaseType: "resolve",
      }),
    );
  });

  it("読めなくなったら選択中でも棚・編集・確認・右クリック追加を出さない", () => {
    render(<TimelinePanel />);
    fireEvent.click(firstPlan());
    fireEvent.click(screen.getByText("予定を削除"));
    act(() => usePlotThreadStore.setState({ plansReadable: false }));
    expect(screen.queryByText("予定の削除")).toBeNull();
    expect(screen.queryByText("予定を削除")).toBeNull();
    expect(screen.queryByText("予定の棚")).toBeNull();
    expect(screen.queryByLabelText("メモ")).toBeNull();
    expect(screen.queryByLabelText("段階")).toBeNull();
    fireEvent.contextMenu(screen.getByTestId("plot-lane-hit-t1"));
    expect(screen.queryByText("予定を追加")).toBeNull();
    expect(screen.queryByLabelText("予定を追加")).toBeNull();
  });

  it("束ね/分岐/終端/override がある状態でインスペクタを開いても落ちない", () => {
    const { getByTestId } = render(<TimelinePanel />);
    const inspector = getByTestId("plot-marker-inspector");
    expect(inspector).toBeTruthy();
    // インスペクタにスレッド編集 UI が出ている（空でない）
    expect(inspector.textContent).toContain("名前");
    // 名前入力に thread 名が入っている（input value は textContent に出ないため value で確認）
    const nameInput = inspector.querySelector("input") as HTMLInputElement;
    expect(nameInput.value).toBe("復讐の糸");
    // ビューポートも描画されている（束ね線/マーカー）
    expect(getByTestId("timeline-panel")).toBeTruthy();
  });

  it("Splitter は固定幅 box で包む（flex-row 直置きだと w-full でビューポートが 0 幅に潰れタイムライン全体が空白になる回帰の gate）", () => {
    const { container } = render(<TimelinePanel />);
    const handle = container.querySelector(
      "[data-splitter-handle]",
    ) as HTMLElement | null;
    expect(handle).toBeTruthy();
    // SplitterHandle(w-full) は固定 px 幅の親 box の内側になければならない。
    const wrapper = handle!.parentElement as HTMLElement;
    expect(wrapper.style.width).toMatch(/px$/);
    // 親 box は flex-row のメイン軸を食わないよう shrink-0。
    expect(wrapper.className).toContain("shrink-0");
  });
});
