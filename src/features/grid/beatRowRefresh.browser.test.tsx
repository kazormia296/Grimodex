import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { GridPanel } from "./GridPanel";
import { registerBeatRowReceiver } from "./beatRowRefresh";
import { readBeatRows } from "./readBeatRows";

vi.mock("@tanstack/react-virtual", (original) => original());
vi.mock("./useGridPanelLifecycle", () => ({ useGridPanelLifecycle: vi.fn() }));
vi.mock("@/features/codex/useEnsureCodexTypeColors", () => ({
  useEnsureCodexTypeColors: vi.fn(),
}));
vi.mock("./readBeatRows", () => ({ readBeatRows: vi.fn() }));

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
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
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
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect([...read.mock.calls[1][0]].sort()).toEqual(["a", "empty"]);
  expect(receive.mock.calls).toEqual([[result]]);
  view.unmount();
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read).toHaveBeenCalledTimes(2);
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
  await waitFor(() => expect(read).toHaveBeenCalled());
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
  await waitFor(() => expect(first()).toBeNull());
  await frames();
  read.mockClear();
  act(() => list.scrollTo(0, 0));
  await waitFor(() => expect(first()).not.toBeNull());
  await waitFor(() => expect(read.mock.calls.flat(2)).toContain("s0"));
});
