import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { AnimatedRegionChrome } from "@/features/layout/AnimatedRegionChrome";
import { RegionContent } from "@/features/layout/RegionContent";
import {
  buildDefaultLayoutState,
  isRegionOpen,
} from "@/features/layout/layoutStateUtils";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { GridPanel } from "./GridPanel";
import { refreshBeatRowFirst, registerBeatRowReceiver } from "./beatRowRefresh";
import { readBeatRows } from "./readBeatRows";

vi.mock("@tanstack/react-virtual", (original) => original());
vi.mock("./useGridPanelLifecycle", () => ({ useGridPanelLifecycle: vi.fn() }));
vi.mock("@/features/codex/useEnsureCodexTypeColors", () => ({
  useEnsureCodexTypeColors: vi.fn(),
}));
vi.mock("./readBeatRows", () => ({ readBeatRows: vi.fn() }));
// 受け手は一つだけなので、この試験の受け手（registerBeatRowReceiver）を本番の受け手で置き換えない。
vi.mock("./beatRowReceiver", () => ({ useBeatRowReceiver: vi.fn() }));

const chapter = makeNodeData({ id: "ch", nodeType: "folder" });
const scene = makeNodeData({ id: "a", parentId: chapter.id });
const empty = makeNodeData({ id: "empty", sortOrder: "b0" });
const read = vi.mocked(readBeatRows);
const result = new Map([
  [
    empty.id,
    { ...empty, fileBacked: false, archivedAt: null, version: 1, beats: [] },
  ],
]);
const receive = vi.fn();
let stop: () => void;
const panel = (isActive = true) => (
  <div className="fixed left-0 top-0 h-[480px] w-[760px]">
    <GridPanel isActive={isActive} />
  </div>
);
const frames = async () => {
  for (let n = 0; n < 3; n++) {
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
  }
};

beforeEach(() => {
  publishCurrentProjectId(scene.projectId);
  setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
  useTreeStore.setState({
    projectId: scene.projectId,
    hydratedProjectId: scene.projectId,
    hydratedWorkspaceOpenRevision: 1,
    nodes: [chapter, scene, empty],
    nodePreviews: {
      a: { placed: null, unplaced: '["beat"]', unplacedBeatIds: ["b"] },
    },
  });
  receive.mockClear();
  read.mockReset().mockResolvedValue(result);
  stop = registerBeatRowReceiver(receive);
});

afterEach(() => {
  cleanup();
  stop();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

it("章列と空の未分類カードを一組にし、パネル休眠で保留と読取結果を捨て、復帰で再読する", async () => {
  let release!: () => void;
  read.mockImplementationOnce(
    () => new Promise((resolve) => (release = () => resolve(result))),
  );
  const view = render(panel());
  await waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 5_000 });
  expect([...read.mock.calls[0][0]].sort()).toEqual(["a", "empty"]);
  window.dispatchEvent(new Event("focus"));
  view.rerender(panel(false));
  expect(
    view.container.querySelector('[data-grid-scene-id="a"]'),
  ).not.toBeNull();
  await act(async () => release());
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(receive).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  view.rerender(panel());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2), {
    timeout: 5_000,
  });
  expect([...read.mock.calls[1][0]].sort()).toEqual(["a", "empty"]);
  expect(receive.mock.calls).toEqual([[result]]);
  view.unmount();
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read).toHaveBeenCalledTimes(2);
});

it("章内のノートを表示・復帰の対象から外し、同じカードの種別変更にも追従する", async () => {
  const note = makeNodeData({
    id: "n",
    parentId: chapter.id,
    nodeType: "note",
    sortOrder: "a1",
  });
  const nodes = [chapter, scene, note];
  useTreeStore.setState({ nodes });
  read.mockImplementation(
    async (ids) =>
      new Map(
        ids.map((id) => [
          id,
          {
            ...result.get(empty.id)!,
            id,
            nodeType: useTreeStore.getState().nodes.find((n) => n.id === id)!
              .nodeType,
          },
        ]),
      ),
  );
  const view = render(panel());
  await waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 5_000 });
  const card = () => view.container.querySelector('[data-grid-scene-id="n"]');
  const mounted = card();
  expect(mounted).not.toBeNull();
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read.mock.calls).toEqual([[["a"]], [["a"]]]);
  expect(receive.mock.calls.map(([rows]) => [...rows.keys()])).toEqual([
    ["a"],
    ["a"],
  ]);
  act(() =>
    useTreeStore.setState({
      nodes: [chapter, scene, { ...note, nodeType: "scene" }],
    }),
  );
  await waitFor(() => expect(read).toHaveBeenLastCalledWith(["n"]), {
    timeout: 5_000,
  });
  expect([...receive.mock.lastCall![0].keys()]).toEqual(["n"]);
  act(() => useTreeStore.setState({ nodes }));
  expect(card()).toBe(mounted);
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read).toHaveBeenLastCalledWith(["a"]);
  expect([...receive.mock.lastCall![0].keys()]).toEqual(["a"]);
});

function BottomRegion() {
  const open = useLayoutStore((s) => isRegionOpen(s.layout.regions.bottom));
  return (
    <div className="fixed left-0 top-0 h-[480px] w-[760px]">
      <AnimatedRegionChrome region="bottom" open={open}>
        <RegionContent region="bottom" orientation="horizontal" />
      </AnimatedRegionChrome>
    </div>
  );
}

it("最後の Grid を閉じると、区画の退出中に解決しても受け渡さず次の組も読まない", async () => {
  useLayoutStore.setState({
    initialized: true,
    layout: buildDefaultLayoutState({ activePanels: { grid: true } }),
  });
  useSettingsStore.setState((s) => ({
    cache: { ...s.cache, "display.reduceMotion": "false" },
  }));
  let release!: () => void;
  read.mockImplementationOnce(
    () => new Promise((resolve) => (release = () => resolve(result))),
  );
  const view = render(<BottomRegion />);
  await waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 5_000 });
  expect(read.mock.calls[0][0]).toContain("empty");
  window.dispatchEvent(new Event("focus"));
  act(() => useLayoutStore.getState().togglePanel("grid"));
  const exiting = () =>
    view.container.querySelector(
      '[data-exiting="true"] [data-slot-panel="grid"] [data-grid-scene-id="empty"]',
    );
  expect(exiting()).not.toBeNull();
  window.dispatchEvent(new Event("focus"));
  release();
  await Promise.resolve();
  expect(exiting()).not.toBeNull();
  expect.soft(receive).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  await waitFor(() => expect(exiting()).toBeNull(), { timeout: 5_000 });
  expect(read).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
});

it("小幅スクロール直後、交差通知前に解決しても DOM に残る画面外の行を返さない", async () => {
  const later = Array.from({ length: 12 }, (_, i) => ({
    ...scene,
    id: `b${i}`,
    sortOrder: `b${i}`,
  }));
  useTreeStore.setState({ nodes: [chapter, scene, ...later] });
  const view = render(panel());
  const list = view.getByTestId("grid-column-list-ch");
  await waitFor(() => expect(read.mock.calls.flat(2)).toContain("a"), {
    timeout: 5_000,
  });
  await frames();
  read.mockClear();
  receive.mockClear();
  let release!: () => void;
  const row = { ...result.get(empty.id)!, id: scene.id };
  read.mockImplementationOnce(
    () =>
      new Promise(
        (resolve) => (release = () => resolve(new Map([[scene.id, row]]))),
      ),
  );
  const active = refreshBeatRowFirst(scene.id);
  await Promise.resolve();
  expect(read).toHaveBeenCalledWith([scene.id]);
  const queued = refreshBeatRowFirst(scene.id);
  const first = list.querySelector('[data-grid-scene-id="a"]')!;
  const top = list.getBoundingClientRect().top;
  list.scrollTop = Math.ceil(first.getBoundingClientRect().bottom - top) + 1;
  expect(first.getBoundingClientRect().bottom).toBeLessThan(top);
  release();
  expect.soft(await active).toBeUndefined();
  expect(first.isConnected).toBe(true);
  expect.soft(receive).not.toHaveBeenCalled();
  expect(await queued).toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
});

it("小幅スクロール直後に入った一件を、交差通知より先に指定しても待機組より先に読む", async () => {
  const later = Array.from({ length: 12 }, (_, i) => ({
    ...scene,
    id: `b${i}`,
    sortOrder: `b${i}`,
  }));
  useTreeStore.setState({ nodes: [chapter, scene, ...later] });
  const list = render(panel()).getByTestId("grid-column-list-ch");
  await waitFor(() => expect(read.mock.calls.flat(2)).toContain(scene.id), {
    timeout: 5_000,
  });
  await frames();
  const bottom = list.getBoundingClientRect().bottom;
  const next = [
    ...list.querySelectorAll<HTMLElement>("[data-grid-scene-id]"),
  ].find((card) => card.getBoundingClientRect().top >= bottom)!;
  const id = next.dataset.gridSceneId!;
  expect(read.mock.calls.flat(2)).not.toContain(id);
  expect(await refreshBeatRowFirst(id)).toBeUndefined();
  read.mockClear();
  let release!: () => void;
  const row = { ...result.get(empty.id)!, id };
  read
    .mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(new Map()))),
    )
    .mockResolvedValue(new Map([[id, row]]));
  window.dispatchEvent(new Event("focus"));
  await Promise.resolve();
  expect(read).toHaveBeenCalledOnce();
  const waiting = read.mock.calls[0][0].at(-1)!;
  window.dispatchEvent(new Event("focus"));
  list.scrollTop = Math.ceil(next.getBoundingClientRect().top - bottom) + 4;
  expect(next.getBoundingClientRect().top).toBeLessThan(bottom);
  const priority = refreshBeatRowFirst(id);
  release();
  await frames();
  expect.soft(await priority).toEqual(row);
  expect(read.mock.calls[1][0]).toEqual([id]);
  expect(read.mock.calls[2][0]).toContain(waiting);
  expect(read.mock.calls.slice(2).flat(2)).not.toContain(id);
});

it("描画済みの画面外行を除き、仮想行が取り外されて戻ったら再読する", async () => {
  const nodes = Array.from({ length: 60 }, (_, i) =>
    makeNodeData({
      id: `s${i}`,
      parentId: chapter.id,
      sortOrder: `a${String(i).padStart(2, "0")}`,
    }),
  );
  useTreeStore.setState({ nodes: [chapter, ...nodes] });
  const view = render(panel());
  const list = view.getByTestId("grid-column-list-ch");
  const first = () => list.querySelector('[data-grid-scene-id="s0"]');
  await waitFor(() => expect(read).toHaveBeenCalled(), { timeout: 5_000 });
  await frames();
  const mounted = list.querySelectorAll("[data-grid-scene-id]");
  const visible = [...mounted].filter(
    (card) =>
      card.getBoundingClientRect().top < list.getBoundingClientRect().bottom,
  );
  expect(visible.length).toBeLessThan(mounted.length);
  read.mockClear();
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read.mock.calls).toEqual([
    [visible.map((card) => card.getAttribute("data-grid-scene-id"))],
  ]);
  act(() => list.scrollTo(0, 2600));
  await waitFor(() => expect(first()).toBeNull(), { timeout: 5_000 });
  await frames();
  read.mockClear();
  act(() => list.scrollTo(0, 0));
  await waitFor(() => expect(first()).not.toBeNull(), { timeout: 5_000 });
  await waitFor(() => expect(read.mock.calls.flat(2)).toContain("s0"), {
    timeout: 5_000,
  });
});
