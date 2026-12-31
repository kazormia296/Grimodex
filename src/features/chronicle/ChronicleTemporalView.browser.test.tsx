import { describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { act, fireEvent, render } from "@testing-library/react";
import { useMemo, useState } from "react";
import { ChronicleTemporalView } from "./ChronicleTemporalView";
import { ChronicleViewport } from "./ChronicleViewport";
import { buildChronicleLayout } from "./chronicleLayout";
import {
  ChronicleToolbar,
  type ChronicleToolbarProps,
} from "./ChronicleToolbar";
import { useChronicleViewportController } from "./useChronicleViewportController";
import { useChronicleStore } from "./chronicleStore";
import { buildChronicleTemporalViewModel } from "./chronicleTemporalViewModel";
import type { ChronicleTemporalInputsV1 } from "@/lib/chronicleTemporalInputs";
import type { EventRow } from "./api";
import type { ChronicleTemporalLayoutResult } from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";

const calendar = { daysPerYear: 365, startYear: 1, seasonBoundaries: [] };
const eventRow = (id: string, title = id): EventRow => ({
  id,
  projectId: "p",
  title,
  note: null,
  detail: null,
  ordinal: "a0",
  primaryCodexId: "c1",
  laneGroup: null,
  locationCodexId: null,
  startTime: 1,
  endTime: null,
  startMinute: null,
  endMinute: null,
  startGranularity: "day",
  endGranularity: "none",
  precision: "exact",
  kind: "generic",
  secret: false,
  revealSceneId: null,
  version: 1,
  createdAt: "",
  updatedAt: "",
});

function toolbarProps(
  temporalViewMode: "date" | "beforeAfter",
  onSetTemporalViewMode: ChronicleToolbarProps["onSetTemporalViewMode"],
): ChronicleToolbarProps {
  const noop = () => undefined;
  return {
    issueCount: 0,
    showLegend: false,
    showEventList: false,
    showInspector: false,
    showEdges: true,
    density: "standard",
    labelsOn: true,
    locked: false,
    calendar: null,
    creating: false,
    onNew: noop,
    onExtract: noop,
    onShowRemovedApprovals: noop,
    removedApprovalCount: null,
    onSaveCalendar: noop,
    onToggleLock: noop,
    onGotoConflict: noop,
    onToggleEdges: noop,
    onZoomIn: noop,
    onZoomOut: noop,
    onFit: noop,
    onToggleLegend: noop,
    onToggleEventList: noop,
    onToggleInspector: noop,
    onSetDensity: noop,
    onToggleLabels: noop,
    temporalViewEnabled: true,
    temporalViewMode,
    onSetTemporalViewMode,
  };
}

function ModeHarness() {
  const [mode, setMode] = useState<"date" | "beforeAfter">("date");
  const viewport = useChronicleViewportController({
    workspaceId: "w",
    workspacePath: "workspace-test",
    projectId: "p",
    dataReady: true,
    dataStart: 0,
    dataEnd: 10,
    eventCount: 2,
    focusDay: 0,
    hasCalendarAxis: true,
  });
  const dateEvents = useMemo(() => [eventRow("a"), eventRow("b")], []);
  const dateLanes = useMemo(
    () => [
      {
        codexId: "c1",
        name: "Person",
        kind: "character",
        unassigned: false,
        eventIds: ["a", "b"],
      },
    ],
    [],
  );
  const dateLayout = useMemo(
    () =>
      buildChronicleLayout({
        events: dateEvents.map((event, index) => ({
          id: event.id,
          title: event.title,
          primaryCodexId: "c1",
          kind: event.kind,
          precision: event.precision,
          sceneLinked: false,
          startDay: index,
          endDay: null,
        })),
        lanes: dateLanes,
        view: viewport.view,
        trackW: 700,
        density: "standard",
        labelsOn: true,
        calendar,
        hasCalendarAxis: true,
        dataStart: 0,
        dataEnd: 10,
        relations: [],
        causalConflictPairs: new Set(),
      }),
    [dateEvents, dateLanes, viewport.view],
  );
  const dateEventsById = useMemo(
    () =>
      new Map(
        dateEvents.map((event) => [
          event.id,
          {
            id: event.id,
            title: event.title,
            kind: event.kind,
            precision: event.precision,
            sceneLinked: false,
            primaryCodexId: "c1",
          },
        ]),
      ),
    [dateEvents],
  );
  return (
    <>
      <ChronicleToolbar {...toolbarProps(mode, setMode)} />
      <output data-testid="saved-date-view">
        {viewport.view.pxPerDay}:{viewport.view.viewStartDay}
      </output>
      <aside data-testid="selection-and-detail">selected:a</aside>
      {mode === "beforeAfter" ? (
        <ChronicleTemporalView
          events={[eventRow("a"), eventRow("b")]}
          layout={{
            sections: [
              {
                id: "a",
                kind: "event",
                stage: 0,
                earliestStage: 0,
                latestStage: 0,
                state: "決定",
                reasons: [],
              },
              {
                id: "b",
                kind: "event",
                stage: 1,
                earliestStage: 1,
                latestStage: 1,
                state: "決定",
                reasons: [],
              },
            ],
            storageEventIds: [],
            disagreements: [],
          }}
          lanes={[
            {
              codexId: "c1",
              name: "Person",
              kind: "character",
              unassigned: false,
              eventIds: ["a", "b"],
            },
          ]}
          selectedEventId="a"
          onSelectEvent={noop}
        />
      ) : (
        <div data-testid="date-view" className="h-[420px]">
          <ChronicleViewport
            view={viewport.view}
            onViewChange={viewport.applyView}
            onMeasureTrack={viewport.setTrackW}
            trackElRef={viewport.trackElRef}
            layout={dateLayout}
            eventsById={dateEventsById}
            selectedEventId="a"
            selectedIds={new Set(["a"])}
            activeLaneKey="c1"
            conflictIds={new Set()}
            relatedIds={new Set()}
            showEdges
            labelsOn
            onSelectEvent={() => undefined}
          />
        </div>
      )}
    </>
  );
}

function noop() {}

function LargeViewHarness({
  events,
  layout,
}: {
  events: EventRow[];
  layout: ChronicleTemporalLayoutResult;
}) {
  const [mode, setMode] = useState<"date" | "beforeAfter">("date");
  return (
    <>
      <ChronicleToolbar {...toolbarProps(mode, setMode)} />
      {mode === "beforeAfter" ? (
        <ChronicleTemporalView
          events={events}
          layout={layout}
          lanes={[
            {
              codexId: "c1",
              name: "Person",
              kind: "character",
              unassigned: false,
              eventIds: events.map(({ id }) => id),
            },
          ]}
          selectedEventId={null}
          onSelectEvent={noop}
        />
      ) : (
        <div data-testid="date-view">Date view</div>
      )}
    </>
  );
}

describe("ChronicleTemporalView browser behavior", () => {
  it("場面の順の列で、日付のない場面を別の場面の下へドラッグできる", async () => {
    const updateStoryTime = vi.fn(async () => {});
    const scenes = [
      { id: "first", title: "出発", storyTimeOrder: "a0" },
      { id: "last", title: "到着", storyTimeOrder: "a1" },
      { id: "unset", title: "寄り道", storyTimeOrder: null },
    ];
    const view = render(
      <ChronicleTemporalView
        events={[eventRow("a")]}
        layout={{ sections: [], storageEventIds: ["a"], disagreements: [] }}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={noop}
        sceneOrder={{ visible: scenes, all: scenes }}
        updateStoryTime={updateStoryTime}
      />,
    );
    const first = view.getByText("出発");
    const last = view.getByText("到着");
    expect(first.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      last.getBoundingClientRect().top,
    );
    await act(() =>
      userEvent.dragAndDrop(view.getByText("寄り道"), first, {
        targetPosition: { x: 8, y: first.getBoundingClientRect().height - 3 },
      }),
    );
    expect(updateStoryTime).toHaveBeenCalledWith("unset", "a0V");
    expect(view.queryByTestId("temporal-node-unset")).toBeNull();
  });

  it("全て未設定でも境目に置いて作中順を付けられ、ロック中は動かせない", async () => {
    const updateStoryTime = vi.fn(async () => {});
    const scenes = [{ id: "only", title: "最初の場面", storyTimeOrder: null }];
    const props = {
      events: [],
      layout: { sections: [], storageEventIds: [], disagreements: [] },
      lanes: [],
      selectedEventId: null,
      onSelectEvent: noop,
      sceneOrder: { visible: scenes, all: scenes },
    };
    const view = render(<ChronicleTemporalView {...props} />);
    const scene = view.getByText("最初の場面");
    expect(scene.draggable).toBe(false);
    view.rerender(
      <ChronicleTemporalView {...props} updateStoryTime={updateStoryTime} />,
    );
    await act(() =>
      userEvent.dragAndDrop(scene, view.getByText("作中順未設定")),
    );
    expect(updateStoryTime).toHaveBeenCalledWith("only", "a0");
  });

  it("round-trips the mode without changing selection or the stored date viewport", async () => {
    const previous = useChronicleStore.getState();
    useChronicleStore.setState({
      pxPerDay: 2.5,
      viewStartDay: -40,
      axisMode: "calendar",
      viewProjectId: "p",
      viewWorkspaceId: "w",
      viewWorkspacePath: "workspace-test",
      selectedEventId: "a",
      selectedEventIds: ["a"],
    });
    try {
      const view = render(<ModeHarness />);
      await act(async () => {});
      expect(view.getByTestId("saved-date-view").textContent).toBe("2.5:-40");
      fireEvent.click(view.getByTestId("chronicle-mode-before-after"));
      expect(view.getByTestId("temporal-node-a")).toBeTruthy();
      const laneOrder = Array.from(
        view
          .getByTestId("chronicle-temporal-view")
          .querySelectorAll("[data-testid^='temporal-lane-']"),
        (lane) => lane.getAttribute("data-testid"),
      );
      fireEvent.click(view.getByTestId("chronicle-mode-date"));
      expect(view.getByTestId("date-view")).toBeTruthy();
      expect(
        view
          .getByTestId("date-view")
          .querySelector("[data-testid='chronicle-lane-gutter']")?.textContent,
      ).toContain("Person");
      expect(view.getByTestId("saved-date-view").textContent).toBe("2.5:-40");
      expect(view.getByTestId("selection-and-detail").textContent).toBe(
        "selected:a",
      );
      expect(useChronicleStore.getState().selectedEventIds).toEqual(["a"]);
      fireEvent.click(view.getByTestId("chronicle-mode-before-after"));
      expect(
        Array.from(
          view
            .getByTestId("chronicle-temporal-view")
            .querySelectorAll("[data-testid^='temporal-lane-']"),
          (lane) => lane.getAttribute("data-testid"),
        ),
      ).toEqual(laneOrder);
    } finally {
      useChronicleStore.setState(previous);
    }
  });

  it("人物名の右から段が始まり、矢印は行き先の節の手前で終わる", () => {
    const reason = { kind: "因果", id: "a|b" } as const;
    const view = render(
      <LargeViewHarness
        events={[eventRow("a"), eventRow("b")]}
        layout={{
          sections: ["a", "b"].map((id, stage) => ({
            id,
            kind: "event",
            stage,
            earliestStage: stage,
            latestStage: stage,
            state: "決定",
            reasons: [reason],
          })),
          storageEventIds: [],
          disagreements: [],
        }}
      />,
    );
    fireEvent.click(view.getByTestId("chronicle-mode-before-after"));
    const name = view.getByText("Person").getBoundingClientRect();
    const first = view.getByTestId("temporal-node-a").getBoundingClientRect();
    const second = view.getByTestId("temporal-node-b").getBoundingClientRect();
    const edge = view.getByTestId("temporal-edge-a-b");
    expect(edge.getAttribute("marker-end")).toBeTruthy();
    expect.soft(edge.getBoundingClientRect().right).toBeLessThan(second.left);
    expect(first.left).toBeGreaterThan(name.right);
  });

  it("switches to the 1,000-event view under two seconds", () => {
    const inputs: ChronicleTemporalInputsV1 = {
      projectId: "p",
      scenes: [],
      calendar: null,
      events: Array.from({ length: 1000 }, (_, index) => ({
        eventId: `event-${String(index).padStart(4, "0")}`,
        ordinal: `o${index}`,
        startTime: index,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        endMinute: null,
        endGranularity: "none",
        precision: "exact",
        linkedSceneIds: [],
        version: 1,
        createdAt: "",
        updatedAt: "",
      })),
    };
    const events = inputs.events.map(({ eventId }) => eventRow(eventId));
    const layoutStarted = performance.now();
    const layout = buildChronicleTemporalViewModel(inputs, [], calendar);
    const modelMs = performance.now() - layoutStarted;
    const view = render(<LargeViewHarness events={events} layout={layout} />);
    const switchStarted = performance.now();
    fireEvent.click(view.getByTestId("chronicle-mode-before-after"));
    const switchMs = performance.now() - switchStarted;
    console.info(
      `Chronicle temporal 1,000-event model: ${modelMs.toFixed(1)} ms; switch: ${switchMs.toFixed(1)} ms`,
    );
    expect(view.getByTestId("temporal-node-event-0000")).toBeTruthy();
    expect(switchMs).toBeLessThan(2000);
  });
});
