import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { reloadExternalLists } from "@/features/concurrency/externalWriteListReloads";
import { LayoutShell } from "@/features/layout/LayoutShell";
import {
  buildDefaultLayoutState,
  removePanelFromSideSlots,
} from "@/features/layout/layoutStateUtils";
import { useLayoutStore } from "@/features/layout/layoutStore";
import type { LayoutRegionId, SlotState } from "@/features/layout/layoutTypes";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { refreshBeatRowFirst, registerBeatRowReceiver } from "./beatRowRefresh";
import { readBeatRows } from "./readBeatRows";

vi.mock("@tanstack/react-virtual", (original) => original());
vi.mock("@/features/layout/EditorArea", () => ({ EditorArea: () => null }));
vi.mock("@/features/layout/panelComponents", async () => ({
  PANEL_COMPONENT_MAP: {
    grid: (await import("./GridPanel")).GridPanel,
    chat: () => null,
  },
}));
vi.mock("./useGridPanelLifecycle", () => ({ useGridPanelLifecycle: vi.fn() }));
vi.mock("@/features/codex/useEnsureCodexTypeColors", () => ({
  useEnsureCodexTypeColors: vi.fn(),
}));
vi.mock("./readBeatRows", () => ({ readBeatRows: vi.fn() }));
// 受け手は一つだけなので、この試験の受け手（registerBeatRowReceiver）を本番の受け手で置き換えない。
vi.mock("./beatRowReceiver", () => ({ useBeatRowReceiver: vi.fn() }));

const scene = makeNodeData({ id: "a" });
const { id, projectId } = scene;
const result = new Map([
  [
    id,
    { ...scene, fileBacked: false, archivedAt: null, version: 1, beats: [] },
  ],
]);
const read = vi.mocked(readBeatRows);
const receive = vi.fn();
let stop: () => void;
const frames = async () => {
  for (let n = 0; n < 4; n++) await new Promise(requestAnimationFrame);
};
const shell = (mode?: string) => (
  <div className="app-shell h-screen w-full">
    <LayoutShell zenMode={mode === "zen"} editorOnly={mode === "editor"} />
  </div>
);

function placeGrid(region: LayoutRegionId) {
  const layout = removePanelFromSideSlots(
    buildDefaultLayoutState({ activePanels: { chat: true } }),
    ["grid"],
  );
  const slot: SlotState = {
    id: "grid-slot",
    panels: ["grid"],
    activePanel: "grid",
    sizeRatio: 1,
  };
  if (region === "center")
    layout.center.segments.unshift({ ...slot, kind: "tool" });
  else layout.regions[region].slots.unshift(slot);
  layout.regions.bottom.size = 400;
  useLayoutStore.setState({
    initialized: true,
    layout,
    maximizedPanelId: null,
  });
}

beforeEach(async () => {
  await page.viewport(1200, 800);
  registerExternalWriteProjectors({
    reloadForeshadows: vi.fn(),
    bumpChronicleRevision: vi.fn(),
    reloadPlotThreads: vi.fn(),
    reloadLabels: vi.fn(),
    reloadProjects: vi.fn(),
  });
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
  useTreeStore.setState({
    projectId,
    hydratedProjectId: projectId,
    hydratedWorkspaceOpenRevision: 1,
    nodes: [scene],
  });
  useSettingsStore.setState((s) => ({
    cache: { ...s.cache, "display.reduceMotion": "true" },
  }));
  read.mockReset().mockResolvedValue(result);
  receive.mockClear();
  stop = registerBeatRowReceiver(receive);
});

afterEach(() => {
  cleanup();
  stop();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
});

it.each<[LayoutRegionId, string]>([
  ["center", "zoom"],
  ["left", "zoom"],
  ["right", "zoom"],
  ["bottom", "zoom"],
  ["center", "zen"],
  ["bottom", "editor"],
])(
  "%s の Grid が %s で休眠したら結果も通知も捨て、解除で一度だけ読む",
  async (region, mode) => {
    placeGrid(region);
    let release!: () => void;
    read.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(result))),
    );
    const view = render(shell());
    await waitFor(() => expect(read).toHaveBeenCalledWith([id]));
    const card = view.container.querySelector("[data-grid-scene-id]")!;
    window.dispatchEvent(new Event("focus"));
    if (mode === "zoom")
      act(() => useLayoutStore.getState().toggleMaximizePanel("chat"));
    else view.rerender(shell(mode));
    expect(getComputedStyle(card).visibility).toBe("hidden");
    if (region === "center" && mode === "zoom") {
      expect(card.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(card.getBoundingClientRect().left).toBeLessThan(innerWidth);
    }
    release();
    await frames();
    expect.soft(receive).not.toHaveBeenCalled();
    expect.soft(read).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("focus"));
    await reloadExternalLists(new Set(["editor"]), projectId, () => true, [
      {
        id: 1,
        projectId,
        sequence: 1,
        eventUid: "uid",
        sessionId: "other",
        domain: "editor",
        opType: "scene-body.save",
        entityType: "scene",
        entityId: id,
        sceneId: id,
        payload: "{}",
        timestamp: 1,
        prevHash: "0",
        hash: "1",
      },
    ]);
    expect.soft(await refreshBeatRowFirst(id)).toBeUndefined();
    await frames();
    expect.soft(receive).not.toHaveBeenCalled();
    expect.soft(read).toHaveBeenCalledOnce();
    if (mode === "zoom")
      act(() => view.getByTestId("zoom-restore-button").click());
    else view.rerender(shell());
    await frames();
    expect(view.container.querySelector("[data-grid-scene-id]")).toBe(card);
    expect(getComputedStyle(card).visibility).toBe("visible");
    expect(read.mock.calls).toEqual([[[id]], [[id]]]);
    expect(receive.mock.calls).toEqual([[result]]);
  },
);

it("中央 Grid の休眠と復帰をまたいだ優先読取は、復帰後の結果と区別する", async () => {
  placeGrid("center");
  render(shell());
  await waitFor(() => expect(receive).toHaveBeenCalledOnce());
  receive.mockClear();
  let release!: () => void;
  read.mockImplementationOnce(
    () => new Promise((resolve) => (release = () => resolve(result))),
  );
  const priority = refreshBeatRowFirst(id);
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(2);
  act(() => useLayoutStore.getState().toggleMaximizePanel("chat"));
  await frames();
  act(() => useLayoutStore.getState().clearMaximize());
  await frames();
  release();
  expect(await priority).toBeUndefined();
  await frames();
  expect(read).toHaveBeenCalledTimes(3);
  expect(receive.mock.calls).toEqual([[result]]);
});

it("交差したままの中央 Grid に休眠中から監視を付けても、付け直しや読取を繰り返さない", async () => {
  placeGrid("center");
  stop();
  const view = render(shell());
  await frames();
  const card = view.container.querySelector("[data-grid-scene-id]")!;
  act(() => useLayoutStore.getState().toggleMaximizePanel("chat"));
  const intersection = vi.fn<IntersectionObserverCallback>();
  const geometry = new IntersectionObserver(intersection);
  geometry.observe(card);
  const observe = vi.spyOn(IntersectionObserver.prototype, "observe");
  const unobserve = vi.spyOn(IntersectionObserver.prototype, "unobserve");
  stop = registerBeatRowReceiver(receive);
  await frames();
  geometry.disconnect();
  expect(intersection.mock.calls[0][0][0].intersectionRatio).toBeGreaterThan(0);
  expect(getComputedStyle(card).visibility).toBe("hidden");
  observe.mockClear();
  unobserve.mockClear();
  const check = vi.spyOn(card, "checkVisibility");
  const queue = vi.spyOn(window, "queueMicrotask");
  await frames();
  expect(observe).not.toHaveBeenCalledWith(card);
  expect(unobserve).not.toHaveBeenCalledWith(card);
  expect(check).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  act(() => useLayoutStore.getState().clearMaximize());
  await frames();
  expect(read.mock.calls).toEqual([[[id]]]);
});
