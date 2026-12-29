import { describe, expect, it } from "vitest";
import type { ChronicleCalendar } from "@/features/chronicle/chronicleTime";
import { adaptEventTemporalRows } from "./eventTemporalAdapter";

const mainEvent = {
  linkedSceneIds: ["scene-1"],
  dateOrigin: "authored",
} as const;
const calendar: ChronicleCalendar = {
  startYear: 1,
  daysPerYear: 365,
  months: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31].map((days, i) => ({
    name: String(i + 1),
    days,
  })),
  seasonBoundaries: [
    { name: "winter", startDayOfYear: 0 },
    { name: "spring", startDayOfYear: 60 },
    { name: "summer", startDayOfYear: 152 },
    { name: "autumn", startDayOfYear: 244 },
  ],
};

describe("adaptEventTemporalRows", () => {
  it("resolves month, year, and season constraints to their calendar spans", async () => {
    const result = await adaptEventTemporalRows({
      projectId: "project-1",
      calendar: {
        calendarRef: "calendar:project-1",
        calendarDigest:
          "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      chronicleCalendar: calendar,
      rows: (["month", "year", "season"] as const).map(
        (granularity, index) => ({
          projectId: "project-1",
          eventId: `period-${granularity}`,
          narrativeEventId: `ne:period-${granularity}`,
          ...mainEvent,
          ordinal: `a${index}`,
          version: 1,
          updatedAt: "2026-08-10T01:02:03.000Z",
          startTime: 65,
          startMinute: null,
          startGranularity: granularity,
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          precision: "exact",
        }),
      ),
    });
    expect(
      result.constraints
        .filter((constraint) => constraint.kind === "absolute-window")
        .map((constraint) => constraint.resolved),
    ).toEqual([
      expect.objectContaining({ startDay: 59, endDay: 89 }),
      expect.objectContaining({ startDay: 60, endDay: 151 }),
      expect.objectContaining({ startDay: 0, endDay: 364 }),
    ]);
  });

  it("omits a period constraint when its calendar span is unavailable", async () => {
    const result = await adaptEventTemporalRows({
      projectId: "project-1",
      calendar: {
        calendarRef: "calendar:project-1",
        calendarDigest:
          "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      rows: [
        {
          projectId: "project-1",
          eventId: "period-month",
          narrativeEventId: "ne:period-month",
          ...mainEvent,
          ordinal: "a0",
          version: 1,
          updatedAt: "2026-08-10T01:02:03.000Z",
          startTime: 65,
          startMinute: null,
          startGranularity: "month",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          precision: "exact",
        },
      ],
    });
    expect(result.constraints).toEqual([]);
  });
  it("places event nodes on the supplied timeline", async () => {
    const timeline = { kind: "alternate", key: "route-a" } as const;
    const result = await adaptEventTemporalRows({
      projectId: "project-1",
      calendar: null,
      timeline,
      rows: [
        {
          projectId: "project-1",
          eventId: "event-a",
          narrativeEventId: "ne:event-a",
          ordinal: "a0",
          linkedSceneIds: ["scene-a"],
          dateOrigin: "authored",
          version: 1,
          updatedAt: "2026-08-10T01:02:03.000Z",
          startTime: null,
          startMinute: null,
          startGranularity: "none",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          precision: "exact",
        },
      ],
    });
    expect(result.nodes[0]?.timeline).toEqual(timeline);
  });

  it("maps Event endpoints and duration while ignoring ordinal", async () => {
    const result = await adaptEventTemporalRows({
      projectId: "project-1",
      calendar: {
        calendarRef: "calendar:project-1",
        calendarDigest:
          "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      rows: [
        {
          projectId: "project-1",
          eventId: "event-1",
          narrativeEventId: "ne:event-1",
          ...mainEvent,
          ordinal: "zzzz",
          version: 4,
          updatedAt: "2026-08-10T01:02:03.000Z",
          startTime: 10,
          startMinute: 60,
          startGranularity: "time",
          endTime: 11,
          endMinute: 120,
          endGranularity: "time",
          precision: "exact",
        },
      ],
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.nodes[0]).toEqual(
      expect.objectContaining({
        id: "tn:event:event-1",
        subject: { kind: "event", eventId: "ne:event-1" },
        shape: "interval",
      }),
    );
    expect(result.constraints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "absolute-window",
          endpoint: "start",
          literal: null,
          resolved: expect.objectContaining({
            startDay: 10,
            endDay: 10,
            startMinute: 60,
            endMinute: 60,
          }),
        }),
        expect.objectContaining({
          kind: "absolute-window",
          endpoint: "end",
          literal: null,
          resolved: expect.objectContaining({
            startDay: 11,
            endDay: 11,
            startMinute: 120,
            endMinute: 120,
          }),
        }),
        expect.objectContaining({
          kind: "duration",
          nodeId: "tn:event:event-1",
          duration: { min: 1500, max: 1500, unit: "minute" },
          authority: "deterministic-derived",
        }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain("zzzz");
    expect(result.freshness[0]).toEqual({
      kind: "event",
      id: "event-1",
      version: 4,
      updatedAt: "2026-08-10T01:02:03.000Z",
    });
  });

  it.each([
    {
      label: "approximate precision",
      precision: "approx",
      startGranularity: "time",
      endGranularity: "time",
      startMinute: 60,
      endMinute: 120,
    },
    {
      label: "unknown precision",
      precision: "unknown",
      startGranularity: "day",
      endGranularity: "day",
      startMinute: null,
      endMinute: null,
    },
    {
      label: "mixed granularity",
      precision: "exact",
      startGranularity: "day",
      endGranularity: "time",
      startMinute: null,
      endMinute: 120,
    },
  ])("does not invent an exact duration for $label", async (variant) => {
    const result = await adaptEventTemporalRows({
      projectId: "project-1",
      calendar: {
        calendarRef: "calendar:project-1",
        calendarDigest:
          "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      rows: [
        {
          projectId: "project-1",
          eventId: "event-1",
          narrativeEventId: "ne:event-1",
          ...mainEvent,
          ordinal: "a0",
          version: 1,
          updatedAt: "2026-08-10T01:02:03.000Z",
          startTime: 10,
          startMinute: variant.startMinute,
          startGranularity: variant.startGranularity,
          endTime: 11,
          endMinute: variant.endMinute,
          endGranularity: variant.endGranularity,
          precision: variant.precision,
        },
      ],
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.constraints.some((item) => item.kind === "duration")).toBe(
      false,
    );
  });

  it("does not convert an ordinal-only Event into temporal evidence", async () => {
    const result = await adaptEventTemporalRows({
      projectId: "project-1",
      calendar: null,
      rows: [
        {
          projectId: "project-1",
          eventId: "event-1",
          narrativeEventId: "ne:event-1",
          ...mainEvent,
          ordinal: "a0",
          version: 0,
          updatedAt: "2026-08-10T01:02:03.000Z",
          startTime: null,
          startMinute: null,
          startGranularity: "none",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          precision: "exact",
        },
      ],
    });

    expect(result.nodes[0]?.shape).toBe("unknown");
    expect(result.constraints).toEqual([]);
  });

  it("rejects a reversed interval and malformed freshness", async () => {
    const result = await adaptEventTemporalRows({
      projectId: "project-1",
      calendar: {
        calendarRef: "calendar:project-1",
        calendarDigest:
          "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      rows: [
        {
          projectId: "project-1",
          eventId: "event-1",
          narrativeEventId: "ne:event-1",
          ...mainEvent,
          ordinal: "a0",
          version: 1.5,
          updatedAt: "",
          startTime: 20,
          startMinute: null,
          startGranularity: "day",
          endTime: 10,
          endMinute: null,
          endGranularity: "day",
          precision: "exact",
        },
      ],
    });

    expect(result.nodes).toEqual([]);
    expect(result.constraints).toEqual([]);
    expect(result.diagnostics[0]?.code).toBe("TEMPORAL_ADAPTER_INVALID_ROW");
  });
});
