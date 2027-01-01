import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import { PlotMarkerInspector } from "@/features/plot-threads/PlotMarkerInspector";
import { useTimelineStore } from "./timelineStore";
import { TimelineViewport } from "./TimelineViewport";

const row = { version: 0, createdAt: "", updatedAt: "" };
const scenes = ["出会い", "手紙", "再会"].map((title, i) => ({
  ...row,
  id: `s${i}`,
  title,
  projectId: "story",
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

function ShelfExample() {
  const open = useTimelineStore((s) => s.inspectorOpen);
  const toggle = useTimelineStore((s) => s.toggleInspector);
  return (
    <div className="flex h-96 bg-background text-foreground">
      <TimelineViewport
        scenes={scenes}
        onSelectScene={() => useTimelineStore.getState().clearSelection()}
        onSelectMarker={(id) => {
          useTimelineStore.getState().setSelectedPlotLinkId(id);
          if (!open) toggle();
        }}
      />
      {open && <PlotMarkerInspector width={240} onClose={toggle} />}
    </div>
  );
}

export default {
  title: "features/timeline/TimelinePlanShelf",
  component: ShelfExample,
  parameters: { layout: "fullscreen" },
  beforeEach() {
    const previousPlot = usePlotThreadStore.getState();
    const previousTimeline = useTimelineStore.getState();
    previousTimeline.clearSelection();
    useTimelineStore.setState({
      showThreads: true,
      inspectorOpen: false,
      zoom: 1,
      scrollOffset: 0,
    });
    usePlotThreadStore.setState({
      plansReadable: true,
      threads: ["旅の目的", "手紙の謎"].map((name, i) => ({
        ...row,
        id: `t${i}`,
        name,
        projectId: "story",
        color: i ? "#b45309" : "#2563eb",
        description: null,
        sortOrder: `a${i}`,
        startNodeId: null,
        endNodeId: null,
      })),
      links: [
        {
          ...row,
          id: "m",
          threadId: "t0",
          nodeId: "s0",
          phaseType: "introduce",
          note: null,
          sortOrder: null,
          semanticKey: "",
        },
      ],
      branches: [],
      plans: ([null, "turn", "resolve"] as const).map((phaseType, i) => ({
        ...row,
        id: `p${i}`,
        threadId: "t0",
        note: `案${i + 1}`,
        phaseType,
        afterNodeId: null,
        sortOrder: `a${i}`,
      })),
    });
    return () => {
      usePlotThreadStore.setState(previousPlot);
      useTimelineStore.setState(previousTimeline);
    };
  },
} satisfies Meta<typeof ShelfExample>;

export const EmptyAndThree: StoryObj<typeof ShelfExample> = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getAllByRole("button", { name: "予定を追加" }),
    ).toHaveLength(2);
    await expect(canvas.queryByText("予定の棚")).toBeNull();
    await expect(
      canvas.getAllByRole("button", { name: /予定.*案/ }),
    ).toHaveLength(3);
    await expect(
      canvas.getByRole("button", { name: /未定.*案1/ }),
    ).toBeVisible();
  },
};
