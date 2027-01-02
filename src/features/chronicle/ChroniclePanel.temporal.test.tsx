// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { events, treeNodes } from "@/db/schema";
import { useProjectStore } from "@/features/project/projectStore";
import { planTiedStoryTimeDrop } from "@/features/timeline/storyTimeDrop";
import { computeTimelineSceneOrder } from "@/features/timeline/timelineSceneOrder";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import type { AuthorOrderRow } from "@/lib/chronicleAuthorOrders";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { ChroniclePanel } from "./ChroniclePanel";
import { useChronicleStore } from "./chronicleStore";

const { flag, centerOnDay } = vi.hoisted(() => ({
  flag: { CHRONICLE_TEMPORAL_VIEW_ENABLED: false },
  centerOnDay: vi.fn(),
}));
const { createEventMock } = vi.hoisted(() => ({
  createEventMock: vi.fn(async (_input: Record<string, unknown>) => ({
    id: "created",
  })),
}));
vi.mock(
  "@/application/chronicle/chronicleCommands",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/chronicle/chronicleCommands")
    >()),
    createChronicleEvent: createEventMock,
  }),
);
vi.mock("./chronicleTemporalViewFlag", () => flag);
vi.mock("./useChronicleViewportController", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./useChronicleViewportController")>();
  return {
    useChronicleViewportController: (
      options: Parameters<typeof actual.useChronicleViewportController>[0],
    ) => ({
      ...actual.useChronicleViewportController(options),
      centerOnDay,
    }),
  };
});

const scenePatch = vi.fn();
const orders: AuthorOrderRow[] = [];
const workspace = "/chronicle-temporal.gdx";
const projectId = "project";
const event = {
  id: "anchor",
  projectId,
  title: "基準の出来事",
  ordinal: "a0",
  kind: "generic",
  primaryCodexId: "person",
  locationCodexId: "east",
  precision: "exact",
  startTime: 20,
  startMinute: null,
  startGranularity: "day",
  endTime: 22,
  endMinute: null,
  endGranularity: "day",
  version: 1,
  createdAt: "",
  updatedAt: "",
  secret: 0,
};

function dbRow(table: typeof events | typeof treeNodes, row: object) {
  return Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([key, column]) => [
      column.name,
      Reflect.get(row, key) ?? null,
    ]),
  );
}

function openPanel(
  enabled: boolean,
  {
    withEvent = true,
    savedOrders = [] as AuthorOrderRow[],
    failOrderList = false,
    datedScene = true,
    extraScenes = [] as {
      id: string;
      title: string;
      storyTimeOrder: string;
      hidden?: boolean;
    }[],
    failPatchAt = 0,
    sceneVersion = 1,
    readDelayMs = 0,
  } = {},
) {
  flag.CHRONICLE_TEMPORAL_VIEW_ENABLED = enabled;
  const scene: TreeNodeData = {
    id: "departure",
    projectId,
    parentId: null,
    nodeType: "scene",
    title: "出発",
    synopsis: null,
    intent: null,
    sortOrder: "a0",
    status: "draft",
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    chronicleStartTime: 10,
    chronicleStartMinute: null,
    chronicleStartGranularity: "day",
    chronicleEndTime: null,
    chronicleEndMinute: null,
    chronicleEndGranularity: "none",
    chroniclePrecision: "exact",
    charCount: 0,
    archivedAt: null,
    createdAt: "",
    updatedAt: "",
  };
  if (!datedScene) {
    scene.chronicleStartTime = null;
    scene.chronicleStartGranularity = "none";
  }
  const savedScenes = [
    { ...scene, version: sceneVersion, hidden: false },
    ...extraScenes.map((extra, index) => ({
      ...scene,
      version: sceneVersion,
      sortOrder: `a${index + 1}`,
      ...extra,
    })),
  ];
  orders.length = 0;
  orders.push(...savedOrders);
  const read = vi.fn(() => ({
    projectId,
    calendar: null,
    events: withEvent
      ? [{ ...event, eventId: event.id, linkedSceneIds: [] }]
      : [],
    scenes: savedScenes
      .filter((saved) => !saved.hidden)
      .map((saved) => ({
        ...saved,
        sceneId: saved.id,
        queryIdentity: datedScene ? scopeDefaultAxes(MAIN_LINE_REFS) : null,
      })),
  }));
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args: {
        sql?: string;
        params?: unknown[];
        payload?: {
          targetId: string;
          startTime: number | null;
          startGranularity: string;
          precision: string;
          storyTimeOrder: string | null;
        };
      },
    ) => {
      if (command === "db_execute") {
        const rows = [];
        if (args.sql?.includes('from "events"') && withEvent) {
          rows.push(dbRow(events, event));
          if (!enabled)
            rows.push(
              dbRow(events, {
                ...event,
                id: "other",
                title: "別の場所",
                locationCodexId: "west",
              }),
            );
        } else if (args.sql?.includes('from "tree_nodes"')) {
          const saved = savedScenes.find((row) => row.id === args.params?.[0]);
          if (saved) rows.push(dbRow(treeNodes, saved));
        }
        return { ok: true, value: { rows } };
      }
      if (command === "temporal_scene_patch" && args.payload) {
        const saved = savedScenes.find(
          (row) => row.id === args.payload?.targetId,
        );
        if (!saved) throw new Error("unknown scene");
        scenePatch(args.payload);
        if (scenePatch.mock.calls.length === failPatchAt)
          throw new Error("broken");
        saved.chronicleStartTime = args.payload.startTime;
        saved.chronicleStartGranularity = args.payload.startGranularity;
        saved.chroniclePrecision = args.payload.precision;
        saved.storyTimeOrder = args.payload.storyTimeOrder;
        saved.version++;
        return {
          ok: true,
          value: {
            sceneId: saved.id,
            version: saved.version,
            updatedAt: String(saved.version),
            changeEventUid: `change-${saved.version}`,
            maintenanceTransactionId: `tx-${saved.version}`,
            undoJournalId: `undo-${saved.version}`,
          },
        };
      }
      if (command === "chronicle_temporal_inputs_read") {
        // 遅い環境をまねる: 読みの応答を少し遅らせ、画面がその前に空の文を出すかを見る。
        if (readDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, readDelayMs));
        }
        return { ok: true, value: read() };
      }
      if (command === "narrative_author_order_list") {
        if (failOrderList) throw new Error("broken");
        return { ok: true, value: [...orders] };
      }
      if (command === "narrative_author_order_create") {
        const { before, after, seen } = args.payload as unknown as Pick<
          AuthorOrderRow,
          "before" | "after" | "seen"
        >;
        orders.push({ orderId: "o1", before, after, rowVersion: 0, seen });
        return { ok: true, value: {} };
      }
      if (command === "narrative_author_order_cancel") {
        orders.length = 0;
        return { ok: true, value: {} };
      }
      return { ok: true, value: null };
    },
  });
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: workspace, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: workspace,
    activeWorkspacePath: workspace,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useProjectStore.setState({ currentProjectId: projectId });
  useTreeStore.setState({
    projectId,
    nodes: savedScenes.map((row) => ({ ...row })),
  });
  render(<ChroniclePanel />);
  return read;
}

afterEach(() => {
  cleanup();
  useGlobalHistoryStore.getState().clear();
  useChronicleStore.setState(useChronicleStore.getInitialState());
  useTreeStore.setState(useTreeStore.getInitialState());
  useProjectStore.setState(useProjectStore.getInitialState());
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.unstubAllGlobals();
  centerOnDay.mockClear();
  createEventMock.mockClear();
  scenePatch.mockClear();
  vi.restoreAllMocks();
});

it("旗が閉じていても一覧と整合警告から対象の日へ寄せる", async () => {
  openPanel(false);
  fireEvent.click(await screen.findByTitle("イベント一覧"));
  const list = within(screen.getByTestId("chronicle-event-list"));
  fireEvent.click(await list.findByText(event.title));
  expect(screen.queryByTestId("chronicle-temporal-mode")).toBeNull();
  expect(centerOnDay).toHaveBeenCalledWith(20);
  centerOnDay.mockClear();
  fireEvent.click(screen.getByTitle("整合警告 2"));
  expect(centerOnDay).toHaveBeenCalledWith(20);
});

it("旗を開けたパネルで前後に切り替え、場面の日付の保存と解除を段と線に反映する", async () => {
  const read = openPanel(true);
  fireEvent.click(await screen.findByTestId("chronicle-mode-before-after"));
  const view = within(screen.getByTestId("chronicle-temporal-view"));
  const left = (id: string) =>
    parseFloat(view.getByTestId(`temporal-node-${id}`).style.left);
  expect(left("departure")).toBeLessThan(left("anchor"));
  expect(view.getByTestId("temporal-edge-departure-anchor")).toBeTruthy();
  const { updateChronicleDate, updateStoryTime } = useTreeStore.getState();
  await act(() => updateChronicleDate("departure", { chronicleStartTime: 30 }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(left("departure")).toBeGreaterThan(left("anchor"));
  expect(view.getByTestId("temporal-edge-anchor-departure")).toBeTruthy();
  await act(() =>
    updateChronicleDate("departure", { chroniclePrecision: "unknown" }),
  );
  expect(read).toHaveBeenCalledTimes(3);
  expect(view.queryByTestId(/^temporal-edge-/)).toBeNull();
  await act(() =>
    updateChronicleDate("departure", { chroniclePrecision: "exact" }),
  );
  expect(view.getByTestId("temporal-edge-anchor-departure")).toBeTruthy();
  await act(() => updateStoryTime("departure", "a0"));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(5));
  expect(read.mock.results.at(-1)?.value.scenes[0].storyTimeOrder).toBe("a0");
  await act(() =>
    updateChronicleDate("departure", { chronicleStartTime: null }),
  );
  expect(read).toHaveBeenCalledTimes(6);
  expect(view.queryByTestId("temporal-node-departure")).toBeTruthy();
  expect(view.queryByTestId(/^temporal-edge-/)).toBeNull();
});

const arrival = { id: "arrival", title: "到着", storyTimeOrder: "a2" };
const tiedScenes = [
  { id: "rest", title: "休憩", storyTimeOrder: "a2" },
  arrival,
  { id: "last", title: "終点", storyTimeOrder: "a2" },
];

async function dragDepartureBeforeArrival() {
  const order = within(await screen.findByTestId("chronicle-scene-order"));
  const departure = order.getByText("出発");
  await waitFor(() => expect(departure.getAttribute("draggable")).toBe("true"));
  fireEvent.dragStart(departure);
  fireEvent.dragOver(order.getByText("到着"), { clientY: 0 });
  fireEvent.drop(order.getByText("到着"), { clientY: 0 });
  return order;
}

it("旗が閉じていれば場面があっても場面の順の列を出さない", async () => {
  const read = openPanel(false, {
    withEvent: false,
    datedScene: false,
    extraScenes: [arrival],
    readDelayMs: 300,
  });
  await screen.findByText("イベントがまだありません。「追加」で作成できます。");
  expect(useTreeStore.getState().nodes).toHaveLength(2);
  // 出来事が無い空の文は、読みの応答より先に出ることがある。読みと場面 2 件を待ってから見る。
  await waitFor(() =>
    expect(read.mock.results.at(-1)?.value.scenes).toHaveLength(2),
  );
  expect(screen.queryByTestId("chronicle-scene-order")).toBeNull();
});

it("列にない同値の場面と上限も含めて Timeline と同じ順で保存し、1 回の undo で戻す", async () => {
  openPanel(true, {
    withEvent: false,
    datedScene: false,
    extraScenes: [
      ...tiedScenes,
      { id: "hidden", title: "非表示", storyTimeOrder: "a2", hidden: true },
      { id: "upper", title: "上限", storyTimeOrder: "a3", hidden: true },
    ],
  });
  const before = useTreeStore.getState().nodes;
  const timeline = computeTimelineSceneOrder(before, "story", "uniform");
  const expected = planTiedStoryTimeDrop(
    timeline.scenes.filter((row) => row.storyTimeOrder !== null),
    "departure",
    "arrival",
  );
  const order = await dragDepartureBeforeArrival();
  const titles = () => order.getAllByTitle(/.+/).map((row) => row.title);
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState().canUndo).toBe(true),
  );
  expect(
    scenePatch.mock.calls.map(([patch]) => ({
      id: patch.targetId,
      order: patch.storyTimeOrder,
    })),
  ).toEqual(expected);
  expect(titles()).toEqual(["休憩", "出発", "到着", "終点"]);
  await act(() => useGlobalHistoryStore.getState().undo());
  expect(titles()).toEqual(["休憩", "到着", "終点", "出発"]);
  expect(
    useTreeStore.getState().nodes.map((row) => row.storyTimeOrder),
  ).toEqual(before.map((row) => row.storyTimeOrder));
  expect(useGlobalHistoryStore.getState().canUndo).toBe(false);
});

it("2 件目の保存が失敗したら通知し、読み直した順を列に表示する", async () => {
  const notify = vi.spyOn(toast, "error");
  const read = openPanel(true, {
    withEvent: false,
    datedScene: false,
    extraScenes: tiedScenes,
    failPatchAt: 2,
  });
  const order = await dragDepartureBeforeArrival();
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith("操作に失敗しました"),
  );
  expect(scenePatch).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const reloaded: TreeNodeData[] = read.mock.results.at(-1)!.value.scenes;
  expect(reloaded.map((row) => row.storyTimeOrder)).toEqual([
    null,
    "a2",
    "a2",
    scenePatch.mock.calls[0][0].storyTimeOrder,
  ]);
  expect(order.getAllByTitle(/.+/).map((row) => row.title)).toEqual(
    computeTimelineSceneOrder(reloaded, "story", "uniform").scenes.map(
      (row) => row.title,
    ),
  );
});

it("出来事も日付もないときに場面を動かすと、現在の版で temporal_scene_patch を送る", async () => {
  openPanel(true, {
    withEvent: false,
    datedScene: false,
    extraScenes: [arrival],
    sceneVersion: 7,
  });
  const order = await dragDepartureBeforeArrival();
  await waitFor(() => expect(scenePatch).toHaveBeenCalledTimes(1));
  expect(scenePatch).toHaveBeenCalledWith(
    expect.objectContaining({
      projectId,
      targetId: "departure",
      baseVersion: 7,
      storyTimeOrder: "a1",
      startTime: null,
      startGranularity: "none",
    }),
  );
  await waitFor(() =>
    expect(
      order.getAllByRole("listitem").map((row) => row.textContent),
    ).toEqual(["出発", "到着"]),
  );
});

it("前後表示の「追加」は、選んでいた日を入れずに出来事を作る", async () => {
  openPanel(true);
  fireEvent.click(await screen.findByTestId("chronicle-mode-before-after"));
  act(() => useChronicleStore.setState({ selectedDay: 20 }));
  fireEvent.click(screen.getByTestId("toolbar-new"));
  await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1));
  const input = createEventMock.mock.calls[0]?.[0];
  expect(input).not.toHaveProperty("startTime");
  expect(input).not.toHaveProperty("startGranularity");
});

it("前後の登録を追加すると一覧と線に出て、日付と逆なら矛盾を示し、外せる", async () => {
  openPanel(true);
  fireEvent.click(await screen.findByTestId("chronicle-mode-before-after"));
  const panel = within(screen.getByTestId("chronicle-author-orders"));
  await panel.findByText("登録した前後はまだありません。");
  const select = (testId: string, value: string) =>
    fireEvent.change(panel.getByTestId(testId), { target: { value } });
  // 場面は 10 日、出来事は 20 日。逆向きの登録は日付と食い違う。
  await waitFor(() =>
    expect(panel.getByTestId("author-order-before")).toHaveProperty(
      "disabled",
      false,
    ),
  );
  select("author-order-before", "event:anchor");
  select("author-order-after", "scene:departure");
  fireEvent.click(panel.getByTestId("author-order-add"));
  const row = await panel.findByTestId("author-order-o1");
  expect(row.textContent).toBe("基準の出来事→場面：出発矛盾外す");
  expect(orders[0]?.seen).toMatchObject({
    before: 1,
    after: { version: 1, chronicleStartTime: 10 },
  });
  fireEvent.click(within(row).getByRole("button"));
  await panel.findByText("登録した前後はまだありません。");
});

it("日付の無い場面を変えた後も、その場面の登録は一度で通る", async () => {
  const read = openPanel(true);
  fireEvent.click(await screen.findByTestId("chronicle-mode-before-after"));
  const panel = within(screen.getByTestId("chronicle-author-orders"));
  const { updateChronicleDate, updateStoryTime } = useTreeStore.getState();
  await act(() =>
    updateChronicleDate("departure", { chronicleStartTime: null }),
  );
  await act(() => updateStoryTime("departure", "a1"));
  await waitFor(() =>
    expect(read.mock.results.at(-1)?.value.scenes[0].storyTimeOrder).toBe("a1"),
  );
  await panel.findByText("登録した前後はまだありません。");
  fireEvent.change(panel.getByTestId("author-order-before"), {
    target: { value: "event:anchor" },
  });
  fireEvent.change(panel.getByTestId("author-order-after"), {
    target: { value: "scene:departure" },
  });
  fireEvent.click(panel.getByTestId("author-order-add"));
  const row = await panel.findByTestId("author-order-o1");
  expect(row.textContent).toBe("基準の出来事→場面：出発外す");
  expect(orders[0]?.seen).toMatchObject({
    after: { storyTimeOrder: "a1", chronicleStartTime: null },
  });
});

const lost: AuthorOrderRow = {
  orderId: "lost",
  before: { kind: "event", eventId: "gone" },
  after: { kind: "scene", sceneId: "gone" },
  rowVersion: 0,
  seen: { before: null, after: null },
};

it.each([
  ["両端の消えた組が残る", { savedOrders: [lost] }, "author-order-lost"],
  ["一覧を読み込めない", { failOrderList: true }, "chronicle-author-orders"],
])(
  "出来事が無く%s時は、空の案内と一覧を両方出す",
  async (_, options, testId) => {
    openPanel(true, { withEvent: false, datedScene: false, ...options });
    await screen.findByTestId(testId);
    expect(
      screen.getByText("イベントがまだありません。「追加」で作成できます。"),
    ).toBeTruthy();
    expect(screen.queryByTestId("chronicle-temporal-view")).toBeNull();
  },
);
