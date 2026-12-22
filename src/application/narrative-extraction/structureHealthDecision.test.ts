import { beforeEach, describe, expect, it, vi } from "vitest";
import { decideStructureHealthFinding } from "@/lib/structureHealth";
import {
  recordStructureHealthDecision,
  snoozeDeadlineMs,
} from "./structureHealthDecision";

vi.mock("@/lib/structureHealth", () => ({
  decideStructureHealthFinding: vi.fn(),
}));

const decideMock = vi.mocked(decideStructureHealthFinding);
const FINDING_ID = "ab".repeat(32);

/** 地方時の時刻（試験の時計）。 */
function at(
  year: number,
  monthIndex: number,
  day: number,
  hour = 9,
  minute = 30,
) {
  return new Date(year, monthIndex, day, hour, minute);
}

describe("snoozeDeadlineMs（画面の時計で作る保留の期限）", () => {
  it("adds seven calendar days for a week and keeps the time of day", () => {
    const now = at(2026, 11, 20);
    expect(snoozeDeadlineMs("week", () => now)).toBe(
      at(2026, 11, 27).getTime(),
    );
  });

  it("carries a week across the year end", () => {
    expect(snoozeDeadlineMs("week", () => at(2026, 11, 28))).toBe(
      at(2027, 0, 4).getTime(),
    );
  });

  it("moves a month forward to the same day of the next month", () => {
    expect(snoozeDeadlineMs("month", () => at(2027, 0, 15))).toBe(
      at(2027, 1, 15).getTime(),
    );
  });

  it("moves the 31st to the last day when the next month is shorter", () => {
    expect(snoozeDeadlineMs("month", () => at(2027, 0, 31))).toBe(
      at(2027, 1, 28).getTime(),
    );
    expect(snoozeDeadlineMs("month", () => at(2028, 0, 31))).toBe(
      at(2028, 1, 29).getTime(),
    );
  });

  it("keeps the 30th in a month of thirty days", () => {
    expect(snoozeDeadlineMs("month", () => at(2026, 3, 30))).toBe(
      at(2026, 4, 30).getTime(),
    );
  });

  it("returns a value after now, so the clock alone sets the deadline", () => {
    const now = at(2026, 11, 20, 23, 59);
    for (const choice of ["week", "month"] as const) {
      expect(snoozeDeadlineMs(choice, () => now)).toBeGreaterThan(
        now.getTime(),
      );
    }
  });
});

describe("recordStructureHealthDecision", () => {
  beforeEach(() => {
    decideMock.mockReset().mockResolvedValue({ outcome: "unchanged" });
  });

  it("sends a snooze with the deadline from the clock and the row's version and lineage", async () => {
    await recordStructureHealthDecision({
      projectId: "project-1",
      lineage: "lineage-1",
      finding: { findingId: FINDING_ID, version: 4 },
      decision: "snooze",
      snoozeChoice: "week",
      clock: () => at(2026, 11, 20),
    });

    expect(decideMock).toHaveBeenCalledWith({
      projectId: "project-1",
      findingId: FINDING_ID,
      expectedVersion: 4,
      expectedLineage: "lineage-1",
      decision: "snooze",
      untilMs: at(2026, 11, 27).getTime(),
    });
  });

  it.each(["confirm", "dismiss", "reopen"] as const)(
    "sends %s without any deadline",
    async (decision) => {
      await recordStructureHealthDecision({
        projectId: "project-1",
        lineage: "lineage-1",
        finding: { findingId: FINDING_ID, version: 4 },
        decision,
      });

      const sent = decideMock.mock.calls[0]?.[0];
      expect(sent?.decision).toBe(decision);
      expect(sent?.untilMs).toBeUndefined();
    },
  );

  it("refuses a snooze that has no chosen period, without sending anything", async () => {
    await expect(
      recordStructureHealthDecision({
        projectId: "project-1",
        lineage: "lineage-1",
        finding: { findingId: FINDING_ID, version: 4 },
        decision: "snooze",
      }),
    ).rejects.toThrow("A snooze needs a deadline choice.");
    expect(decideMock).not.toHaveBeenCalled();
  });

  it("passes the outcome through unchanged", async () => {
    decideMock.mockResolvedValue({ outcome: "applied", version: 5 });
    await expect(
      recordStructureHealthDecision({
        projectId: "project-1",
        lineage: "lineage-1",
        finding: { findingId: FINDING_ID, version: 4 },
        decision: "confirm",
      }),
    ).resolves.toEqual({ outcome: "applied", version: 5 });
  });
});
