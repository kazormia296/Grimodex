import { act, cleanup, render, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import { useTimelineStore } from "./timelineStore";
import { TimelineViewport } from "./TimelineViewport";

afterEach(cleanup);

it("棚はレーン右端に収まり、場面間隔・マーカー位置・横スクロール範囲を変えない", async () => {
  const row = { createdAt: "", updatedAt: "", version: 0 };
  const scenes = Array.from({ length: 12 }, (_, i) => ({
    ...row,
    id: `s${i}`,
    title: `Scene ${i}`,
    projectId: "p",
    parentId: null,
    nodeType: "scene" as const,
    synopsis: null,
    intent: null,
    sortOrder: `a${i}`,
    status: "draft",
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
  }));
  useTimelineStore.setState({ showThreads: true, zoom: 1, scrollOffset: 0 });
  usePlotThreadStore.setState({
    plansReadable: false,
    threads: ["t", "next"].map((id, i) => ({
      ...row,
      id,
      projectId: "p",
      name: id,
      color: null,
      description: null,
      sortOrder: `a${i}`,
      startNodeId: null,
      endNodeId: null,
    })),
    links: [
      {
        ...row,
        id: "m",
        threadId: "t",
        nodeId: "s11",
        phaseType: "turn",
        note: null,
        sortOrder: null,
        semanticKey: "",
      },
    ],
    plans: Array.from({ length: 20 }, (_, i) => ({
      ...row,
      id: `p${i}`,
      threadId: "t",
      phaseType: null,
      note: "",
      afterNodeId: null,
      sortOrder: `a${i}`,
    })),
  });
  const select = vi.fn();
  const { getByTestId, getByRole, container } = render(
    <div className="flex h-96 w-[360px]">
      <TimelineViewport
        scenes={scenes}
        onSelectScene={() => {}}
        onSelectMarker={select}
      />
    </div>,
  );
  const scroll = getByTestId("timeline-scroll-container");
  scroll.scrollLeft = scroll.scrollWidth;
  const geometry = () => ({
    width: scroll.scrollWidth,
    offset: scroll.scrollLeft,
    end: getByTestId("plot-lane-hit-t").getBoundingClientRect().right,
    marker: getByTestId("plot-marker-m").getBoundingClientRect().toJSON(),
    next: getByTestId("plot-lane-hit-next").getBoundingClientRect().top,
    scenes: [...container.querySelectorAll("[data-node-id] circle")].map(
      (el) => el.getBoundingClientRect().left,
    ),
  });
  const before = geometry();
  expect(before.offset).toBeGreaterThan(0);
  expect(before.scenes.length).toBeGreaterThan(1);
  act(() => usePlotThreadStore.setState({ plansReadable: true }));
  expect(geometry()).toEqual(before);
  const group = getByRole("group", { name: /^t: .*予定の棚/ });
  const shelf = group.parentElement!.getBoundingClientRect();
  const lane = getByTestId("plot-lane-hit-t");
  const next = getByTestId("plot-lane-hit-next");
  expect(shelf.right).toBeCloseTo(before.end, 0);
  expect(shelf.width).toBe(244);
  expect(shelf.top).toBeGreaterThan(before.marker.bottom);
  expect(shelf.bottom).toBeLessThanOrEqual(lane.getBoundingClientRect().bottom);
  expect(shelf.bottom).toBeLessThanOrEqual(before.next);
  expect(document.elementFromPoint(shelf.right - 10, before.next + 1)).toBe(
    next,
  );
  expect(document.elementFromPoint(shelf.left + 2, shelf.top + 4)).toBe(lane);
  expect(before.marker.left).toBeGreaterThan(shelf.left);
  // レーンの移動中のように印と棚を重ね、実際のヒット先を確かめる。
  const marker = getByTestId("plot-marker-m");
  marker.setAttribute(
    "transform",
    `translate(0 ${shelf.top + shelf.height / 2 - before.marker.y - before.marker.height / 2})`,
  );
  await act(() => userEvent.click(marker));
  expect(select).toHaveBeenCalledWith("m");

  const empty = getByRole("group", { name: /^next: .*予定の棚/ });
  const add = within(empty).getByRole("button", { name: "予定を追加" });
  expect(empty.textContent).toBe("");
  expect(empty.getBoundingClientRect().width).toBe(
    add.getBoundingClientRect().width,
  );
  const faint = getComputedStyle(add).color;
  await userEvent.hover(next);
  expect(getComputedStyle(add).color).not.toBe(faint);
  await userEvent.unhover(next);
  add.focus();
  expect(getComputedStyle(add).color).not.toBe(faint);
});
