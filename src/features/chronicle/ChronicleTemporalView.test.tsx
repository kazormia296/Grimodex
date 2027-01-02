// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { ChronicleTemporalView } from "./ChronicleTemporalView";
import type { EventRow } from "./api";
import type { ChronicleTemporalLayoutResult } from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";
import { buildChronicleTemporalViewModel } from "./chronicleTemporalViewModel";
import { buildSceneEventRow } from "./sceneEventAdapter";
import type { TreeNodeData } from "@/features/tree/treeStore";
import type { ChronicleTemporalInputsV1 } from "@/lib/chronicleTemporalInputs";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import jaLocale from "@/locales/ja.json";
import enLocale from "@/locales/en.json";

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

const calendar = { daysPerYear: 365, startYear: 1, seasonBoundaries: [] };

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
  it("keeps the new temporal labels aligned across locales", () => {
    const keys = [
      "temporalBorrowed",
      "temporalConflict",
      "temporalConflictMark",
      "temporalDrawGroup",
    ] as const;
    for (const key of keys) {
      expect(jaLocale.chronicle[key]).toBeTruthy();
      expect(enLocale.chronicle[key]).toBeTruthy();
    }
  });

  it("labels only app-provisional dates in the temporal event", () => {
    const { getByText, getByTestId } = render(
      <ChronicleTemporalView
        events={[
          event("before", "仮の日付あり", "c1"),
          event("after", "通常の日付", "c1"),
        ]}
        provisionalEventIds={new Set(["before"])}
        layout={{ ...layout, storageEventIds: [], sections: layout.sections }}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    expect(getByText("アプリが仮に入れた日付")).toBeTruthy();
    expect(getByTestId("temporal-node-after").textContent).not.toContain(
      "アプリが仮に入れた日付",
    );
  });

  it("shows borrowed spans with calendar dates without changing inputs", () => {
    const row = event("borrowed", "借り手", null);
    const span = { start: 1440, end: 4320 };
    const source = {
      ...layout,
      sections: [
        {
          ...layout.sections[0],
          id: "borrowed",
          borrowedSpan: span,
        },
      ],
      storageEventIds: [],
    };
    const snapshot = structuredClone({ row, source });
    const { getByTestId } = render(
      <ChronicleTemporalView
        events={[row]}
        layout={source}
        calendar={calendar}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    expect(getByTestId("temporal-node-borrowed").textContent).toContain(
      "借りた期間 1年第2日–1年第3日",
    );
    expect(getByTestId("temporal-node-borrowed").textContent).not.toContain(
      "1440",
    );
    expect({ row, source }).toEqual(snapshot);
  });

  it("shows both titled sides of a draw-time conflict", () => {
    const scene = { ...event("scene:scene-a", "場面の題名", null) };
    const conflictLayout: ChronicleTemporalLayoutResult = {
      sections: [
        { ...layout.sections[0], id: "event:before" },
        { ...layout.sections[0], id: "scene:scene-a", kind: "scene" },
      ],
      storageEventIds: [],
      disagreements: [],
      drawConflicts: [
        {
          eventId: "before",
          left: { id: "event:before", span: { start: 1440, end: 2880 } },
          right: { id: "scene:scene-a", span: { start: 4320, end: 5760 } },
        },
      ],
    };
    const { getByTestId } = render(
      <ChronicleTemporalView
        events={[events[0], scene]}
        layout={conflictLayout}
        calendar={calendar}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    expect(
      getByTestId("temporal-conflict-0-event:before").textContent,
    ).toContain("前の出来事");
    expect(
      getByTestId("temporal-conflict-0-scene:scene-a").textContent,
    ).toContain("場面：場面の題名");
    expect(
      getByTestId("temporal-conflict-0-event:before").textContent,
    ).toContain("1年第2日–1年第2日");
    expect(
      getByTestId("temporal-conflict-0-scene:scene-a").textContent,
    ).toContain("1年第4日–1年第4日");
  });

  it("marks only sections with draw containment reasons as one group", () => {
    const { getByTestId } = render(
      <ChronicleTemporalView
        events={events}
        layout={{
          ...layout,
          sections: [
            {
              ...layout.sections[0],
              reasons: [
                { kind: "間に起きる", id: "during:event:before:scene:s" },
              ],
            },
            { ...layout.sections[1], reasons: [] },
          ],
        }}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    expect(
      getByTestId("temporal-node-before").getAttribute("data-draw-group"),
    ).toBeTruthy();
    expect(
      getByTestId("temporal-node-after").hasAttribute("data-draw-group"),
    ).toBe(false);
  });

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

  it("renders and selects dated scenes through the temporal builder and scene adapter", () => {
    const onSelectEvent = vi.fn();
    const dated = {
      id: "dated",
      projectId: "p",
      parentId: null,
      nodeType: "scene",
      title: "日付のある場面",
      synopsis: null,
      intent: null,
      sortOrder: "a0",
      status: "draft",
      storyTimeOrder: "a5",
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      chronicleStartTime: 5,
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
    } satisfies TreeNodeData;
    const primaryAxis = scopeDefaultAxes(MAIN_LINE_REFS);
    const inputs: ChronicleTemporalInputsV1 = {
      projectId: "p",
      scenes: [
        {
          sceneId: "dated",
          storyTimeOrder: "a5",
          chronicleStartTime: 5,
          chronicleStartMinute: null,
          chronicleStartGranularity: "day",
          chronicleEndTime: null,
          chronicleEndMinute: null,
          chronicleEndGranularity: "none",
          chroniclePrecision: "exact",
          queryIdentity: primaryAxis,
          version: 1,
          updatedAt: "",
        },
        {
          sceneId: "undated",
          storyTimeOrder: "a6",
          chronicleStartTime: null,
          chronicleStartMinute: null,
          chronicleStartGranularity: "none",
          chronicleEndTime: null,
          chronicleEndMinute: null,
          chronicleEndGranularity: "none",
          chroniclePrecision: "exact",
          queryIdentity: primaryAxis,
          version: 1,
          updatedAt: "",
        },
      ],
      events: [],
      calendar: null,
    };
    const sceneLayout = buildChronicleTemporalViewModel(inputs, [], {
      daysPerYear: 365,
      startYear: 1,
      seasonBoundaries: [],
    });
    const { getByTestId, queryByTestId } = render(
      <ChronicleTemporalView
        events={[buildSceneEventRow(dated)]}
        layout={sceneLayout}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={onSelectEvent}
      />,
    );
    const scene = getByTestId("temporal-node-dated");
    expect(scene.textContent).toContain("場面：日付のある場面");
    expect(queryByTestId("temporal-node-undated")).toBeTruthy();
    fireEvent.click(scene);
    expect(onSelectEvent).toHaveBeenCalledWith("scene:dated");
  });

  it("deduplicates date and causality edges with the same endpoints", () => {
    const { getAllByTestId } = render(
      <ChronicleTemporalView
        events={events}
        layout={{
          ...layout,
          sections: layout.sections.map((section) => ({
            ...section,
            reasons: [
              ...section.reasons,
              { kind: "日付" as const, id: "before|after" },
            ],
          })),
        }}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    expect(getAllByTestId("temporal-edge-before-after")).toHaveLength(1);
  });

  it("因果を隠しても日付と場面の順の線を残す（因果との重複を含む）", () => {
    const { getByTestId, queryByTestId } = render(
      <ChronicleTemporalView
        events={events}
        layout={{
          ...layout,
          sections: [
            {
              ...layout.sections[0],
              reasons: [
                { kind: "因果", id: "before|after" },
                { kind: "因果", id: "before|unknown" },
                { kind: "日付", id: "before|unknown" },
                { kind: "場面の順", id: "after|unknown" },
              ],
            },
            { ...layout.sections[1], reasons: [] },
            { ...layout.sections[1], id: "unknown", stage: 2, reasons: [] },
          ],
          storageEventIds: [],
        }}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
        showEdges={false}
      />,
    );
    expect(queryByTestId("temporal-edge-before-after")).toBeNull();
    for (const from of ["before", "after"]) {
      expect(
        getByTestId(`temporal-edge-${from}-unknown`).getAttribute(
          "stroke-dasharray",
        ),
      ).toBeNull();
    }
  });

  it("keeps date edges solid", () => {
    const { getByTestId } = render(
      <ChronicleTemporalView
        events={events}
        layout={{
          ...layout,
          sections: layout.sections.map((section) => ({
            ...section,
            reasons: [{ kind: "日付", id: "before|after" }],
          })),
        }}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    const edge = getByTestId("temporal-edge-before-after");
    expect(edge.getAttribute("stroke-dasharray")).toBeNull();
    expect(edge.getAttribute("marker-end")).toMatch(/^url\(#temporal-arrow-/);
  });

  it("shows selection on a storage item", () => {
    const { getByTestId } = render(
      <ChronicleTemporalView
        events={events}
        layout={layout}
        lanes={[]}
        selectedEventId="unknown"
        onSelectEvent={vi.fn()}
      />,
    );
    const storage = getByTestId("temporal-storage-unknown");
    expect(storage.getAttribute("aria-pressed")).toBe("true");
    expect(storage.className).toContain("border-primary");
  });

  it("renders causal edges dashed with arrows; selection stays interactive", () => {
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
    expect(
      getByTestId("temporal-edge-before-after").getAttribute("marker-end"),
    ).toMatch(/^url\(#temporal-arrow-/);
    expect(getByTestId("temporal-storage-unknown")).toBeTruthy();
    expect(before.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(after);
    expect(onSelectEvent).toHaveBeenCalledWith("after");
  });

  it("作者の登録を線で結び、日付と逆の登録は結ばずに食い違いにする", () => {
    const dated = (eventId: string, startTime: number | null) => ({
      eventId,
      ordinal: eventId,
      startTime,
      startMinute: null,
      startGranularity: startTime === null ? "none" : "day",
      endTime: null,
      endMinute: null,
      endGranularity: "none",
      precision: startTime === null ? "unknown" : "exact",
      linkedSceneIds: [],
      version: 1,
      createdAt: "",
      updatedAt: "",
    });
    const order = (orderId: string, before: string, after: string) => ({
      orderId,
      before: { kind: "event" as const, eventId: before },
      after: { kind: "event" as const, eventId: after },
      rowVersion: 0,
      seen: { before: 1, after: 1 },
    });
    const built = buildChronicleTemporalViewModel(
      {
        projectId: "p",
        scenes: [],
        events: [dated("before", 1), dated("after", 2), dated("unknown", null)],
        calendar: null,
      },
      [],
      { daysPerYear: 365, startYear: 1, seasonBoundaries: [] },
      [order("o1", "before", "unknown"), order("o2", "after", "before")],
    );
    // happy-dom の表示幅は 0 なので、線が出るのは 1 段目の節に接するもの。
    expect(built.storageEventIds).toEqual([]);
    expect(built.disagreements).toEqual(["o2"]);
    const { getByTestId, queryByTestId } = render(
      <ChronicleTemporalView
        events={events}
        layout={built}
        lanes={[]}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    expect(getByTestId("temporal-edge-before-unknown")).toBeTruthy();
    expect(queryByTestId("temporal-edge-after-before")).toBeNull();
  });
});
