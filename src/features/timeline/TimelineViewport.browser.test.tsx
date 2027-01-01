import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import { useTimelineStore } from "./timelineStore";
import { TimelineViewport } from "./TimelineViewport";

afterEach(cleanup);

it("棚はレーン右端に収まり、場面間隔・マーカー位置・横スクロール範囲を変えない", () => {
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
    threads: [
      {
        ...row,
        id: "t",
        projectId: "p",
        name: "筋",
        color: null,
        description: null,
        sortOrder: "a0",
        startNodeId: null,
        endNodeId: null,
      },
    ],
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
  const { getByTestId, getByRole, container } = render(
    <div className="flex h-96 w-[360px]">
      <TimelineViewport scenes={scenes} onSelectScene={() => {}} />
    </div>,
  );
  const scroll = getByTestId("timeline-scroll-container");
  scroll.scrollLeft = scroll.scrollWidth;
  const geometry = () => ({
    width: scroll.scrollWidth,
    offset: scroll.scrollLeft,
    end: getByTestId("plot-lane-hit-t").getBoundingClientRect().right,
    marker: getByTestId("plot-marker-m").getBoundingClientRect().left,
    scenes: [...container.querySelectorAll("[data-node-id] circle")].map(
      (el) => el.getBoundingClientRect().left,
    ),
  });
  const before = geometry();
  expect(before.offset).toBeGreaterThan(0);
  expect(before.scenes.length).toBeGreaterThan(1);
  act(() => usePlotThreadStore.setState({ plansReadable: true }));
  expect(geometry()).toEqual(before);
  const shelf = getByRole("group", {
    name: /予定の棚/,
  }).getBoundingClientRect();
  expect(shelf.right).toBeCloseTo(before.end, 0);
  expect(shelf.top).toBeGreaterThan(
    getByTestId("plot-marker-m").getBoundingClientRect().bottom,
  );
});
