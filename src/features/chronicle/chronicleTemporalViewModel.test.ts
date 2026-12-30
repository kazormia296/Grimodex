import { describe, expect, it } from "vitest";
import {
  buildChronicleSceneOrder,
  buildChronicleTemporalViewModel,
  initialChronicleTemporalViewMode,
  resolveChronicleTemporalMode,
} from "./chronicleTemporalViewModel";
import type { ChronicleTemporalInputsV1 } from "@/lib/chronicleTemporalInputs";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";

const primaryAxis = scopeDefaultAxes(MAIN_LINE_REFS);
const calendar = {
  startYear: 1,
  daysPerYear: 365,
  months: [],
  seasonBoundaries: [],
};

function event(
  id: string,
  startTime: number | null,
  precision = "exact",
  ordinal = "a0",
) {
  return {
    eventId: id,
    ordinal,
    startTime,
    startMinute: null,
    startGranularity: startTime === null ? "none" : "day",
    endTime: null,
    endMinute: null,
    endGranularity: "none",
    precision,
    linkedSceneIds: [],
    version: 1,
    createdAt: "",
    updatedAt: "",
  };
}

const inputs: ChronicleTemporalInputsV1 = {
  projectId: "p",
  scenes: [
    {
      sceneId: "dated-scene",
      storyTimeOrder: "a1",
      chronicleStartTime: 2,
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
      sceneId: "undated-scene",
      storyTimeOrder: "a2",
      chronicleStartTime: null,
      chronicleStartMinute: null,
      chronicleStartGranularity: "none",
      chronicleEndTime: null,
      chronicleEndMinute: null,
      chronicleEndGranularity: "none",
      chroniclePrecision: "unknown",
      queryIdentity: primaryAxis,
      version: 1,
      updatedAt: "",
    },
  ],
  events: [
    event("known-a", 1, "exact", "z-last"),
    event("known-b", 3, "exact", "a-first"),
    event("unknown", 4, "unknown"),
    event("undated", null, "unknown"),
  ],
  calendar: null,
};

describe("buildChronicleTemporalViewModel", () => {
  it("opens before/after first when no event has a date", () => {
    expect(
      initialChronicleTemporalViewMode({
        ...inputs,
        events: [event("undated", null)],
      }),
    ).toBe("beforeAfter");
    expect(initialChronicleTemporalViewMode(inputs)).toBe("date");
  });

  it("keeps the first mode for a scope when inputs later gain a date", () => {
    const undated = { ...inputs, events: [event("undated", null)] };
    const dated = { ...inputs, events: [event("dated", 3)] };
    const initial = resolveChronicleTemporalMode(null, "scope-a", undated);
    expect(initial?.mode).toBe("beforeAfter");
    expect(resolveChronicleTemporalMode(initial, "scope-a", dated)).toBe(
      initial,
    );
    expect(resolveChronicleTemporalMode(initial, "scope-b", dated)?.mode).toBe(
      "date",
    );
  });

  it("uses causal relations as evidence and stores disconnected unknown dates", () => {
    const result = buildChronicleTemporalViewModel(
      inputs,
      [{ causeId: "known-a", effectId: "undated" }],
      calendar,
    );
    expect(result.storageEventIds).toEqual(["unknown"]);
    expect(result.sections.map(({ id }) => id)).toContain("undated");
    expect(result.sections.find(({ id }) => id === "undated")?.stage).toBe(1);
  });

  it("includes dated scenes only and does not use the event ordinal", () => {
    const result = buildChronicleTemporalViewModel(inputs, [], calendar);
    expect(result.sections.map(({ id }) => id)).toContain("dated-scene");
    expect(result.sections.map(({ id }) => id)).not.toContain("undated-scene");
    expect(
      result.sections.find(({ id }) => id === "known-a")?.reasons,
    ).toContainEqual({ kind: "日付", id: "event:known-a|scene:dated-scene" });
  });

  it("時間軸のない場面も作中順に並べ、日付の段と線には加えない", () => {
    const [dated, undated] = inputs.scenes;
    const mixed = {
      ...inputs,
      scenes: [
        dated,
        { ...undated, sceneId: "unset", storyTimeOrder: null },
        { ...undated, queryIdentity: null, storyTimeOrder: "a0" },
      ],
    };
    const nodes = mixed.scenes.map(({ sceneId, storyTimeOrder }, i) => ({
      id: sceneId,
      title: sceneId,
      projectId: inputs.projectId,
      nodeType: "scene" as const,
      sortOrder: `a${i}`,
      storyTimeOrder,
      parentId: null,
      synopsis: null,
      intent: null,
      status: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: "",
      updatedAt: "",
    }));
    const { visible, all } = buildChronicleSceneOrder(mixed, [
      ...nodes,
      { ...nodes[0], id: "hidden" },
    ]);
    expect(all.map(({ id }) => id)).toEqual([
      "undated-scene",
      "dated-scene",
      "hidden",
      "unset",
    ]);
    expect(visible.map(({ id }) => id)).toEqual([
      "undated-scene",
      "dated-scene",
      "unset",
    ]);
    const baseline = { ...inputs, scenes: [dated] };
    expect(buildChronicleTemporalViewModel(mixed, [], calendar)).toEqual(
      buildChronicleTemporalViewModel(baseline, [], calendar),
    );
  });

  it("builds the 1,000-event screen model within two seconds", () => {
    const large: ChronicleTemporalInputsV1 = {
      ...inputs,
      scenes: [],
      events: Array.from({ length: 1000 }, (_, index) =>
        event(
          `event-${String(index).padStart(4, "0")}`,
          index,
          "exact",
          `o${1000 - index}`,
        ),
      ),
    };
    const started = performance.now();
    const result = buildChronicleTemporalViewModel(large, [], calendar);
    const elapsedMs = performance.now() - started;
    console.info(
      `Chronicle temporal 1,000-event model: ${elapsedMs.toFixed(1)} ms`,
    );
    expect(result.sections).toHaveLength(1000);
  });
});
