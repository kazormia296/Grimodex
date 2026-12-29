// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { ChronicleTemporalView } from "./ChronicleTemporalView";
import type { EventRow } from "./api";
import type { ChronicleTemporalLayoutResult } from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";

function event(
  id: string,
  title: string,
  primaryCodexId: string | null,
): EventRow {
  return {
    id,
    projectId: "p",
    title,
    note: null,
    detail: null,
    ordinal: "a0",
    primaryCodexId,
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
  };
}

const events = [
  event("before", "前の出来事", "c1"),
  event("after", "後の出来事", "c1"),
  event("unknown", "不明の日付", null),
];
const layout: ChronicleTemporalLayoutResult = {
  sections: [
    {
      id: "before",
      kind: "event",
      stage: 0,
      earliestStage: 0,
      latestStage: 0,
      state: "決定",
      reasons: [{ kind: "因果", id: "before|after" }],
    },
    {
      id: "after",
      kind: "event",
      stage: 1,
      earliestStage: 1,
      latestStage: 1,
      state: "決定",
      reasons: [{ kind: "因果", id: "before|after" }],
    },
  ],
  storageEventIds: ["unknown"],
  disagreements: [],
};

describe("ChronicleTemporalView", () => {
  it("stacks events sharing a stage within their existing character lane", () => {
    const { getByTestId } = render(
      <ChronicleTemporalView
        events={[...events, event("same-stage", "同じ段", "c1")]}
        layout={{
          ...layout,
          sections: [
            ...layout.sections,
            {
              id: "same-stage",
              kind: "event",
              stage: 0,
              earliestStage: 0,
              latestStage: 0,
              state: "未定",
              reasons: [],
            },
          ],
          storageEventIds: [],
        }}
        lanes={[
          {
            codexId: "c1",
            name: "人物",
            kind: "character",
            unassigned: false,
            eventIds: ["before", "after", "same-stage"],
          },
        ]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    expect(getByTestId("temporal-node-before").style.top).not.toBe(
      getByTestId("temporal-node-same-stage").style.top,
    );
  });

  it("renders dated scenes with a scene label and keeps scene selection separate", () => {
    const onSelectEvent = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <ChronicleTemporalView
        events={[
          ...events,
          event("scene:dated", "日付のある場面", null),
          event("scene:undated", "日付のない場面", null),
        ]}
        layout={{
          ...layout,
          sections: [
            ...layout.sections,
            {
              id: "scene:dated",
              kind: "scene",
              stage: 2,
              earliestStage: 2,
              latestStage: 2,
              state: "決定",
              reasons: [],
            },
          ],
        }}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={onSelectEvent}
      />,
    );

    const scene = getByTestId("temporal-node-scene:dated");
    expect(scene.textContent).toContain("場面：日付のある場面");
    expect(scene.style.left).not.toBe("");
    expect(queryByTestId("temporal-node-scene:undated")).toBeNull();
    fireEvent.click(scene);
    expect(onSelectEvent).toHaveBeenCalledWith("scene:dated");
  });

  it("renders fixed stage positions, dashed causality and storage; selection stays interactive", () => {
    const onSelectEvent = vi.fn();
    const { getByTestId } = render(
      <ChronicleTemporalView
        events={events}
        layout={layout}
        lanes={[
          {
            codexId: "c1",
            name: "人物",
            kind: "character",
            unassigned: false,
            eventIds: ["before", "after"],
          },
        ]}
        selectedEventId="before"
        onSelectEvent={onSelectEvent}
      />,
    );
    const before = getByTestId("temporal-node-before");
    const after = getByTestId("temporal-node-after");
    expect(Number.parseFloat(after.style.left)).toBeGreaterThan(
      Number.parseFloat(before.style.left),
    );
    expect(
      getByTestId("temporal-edge-before-after").getAttribute(
        "stroke-dasharray",
      ),
    ).toBe("5 4");
    expect(getByTestId("temporal-storage-unknown")).toBeTruthy();
    expect(before.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(after);
    expect(onSelectEvent).toHaveBeenCalledWith("after");
  });
});
