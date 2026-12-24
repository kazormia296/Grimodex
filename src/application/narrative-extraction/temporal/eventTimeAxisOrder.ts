import {
  type ChronicleDateInput,
  chronicleDateSpan,
  hasChronicleDate,
  monthSpanOf,
  seasonSpanOf,
  yearSpanOf,
} from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import type { ChronicleCalendar } from "@/features/chronicle/chronicleTime";
import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import { temporalTimelineKey } from "@/features/narrative-extraction/temporal/timeline";
import { timeAxisKey } from "./timeAxisKey";

type Scenes = ReadonlyMap<string, Binding["queryIdentity"]>;
interface EventStart extends ChronicleDateInput {
  linkedSceneIds: readonly string[];
  dateOrigin: "authored" | "provisional";
}

type Order =
  | { kind: "undetermined"; marks: [] }
  | {
      kind: "before" | "after" | "same-instant" | "same-day";
      marks:
        | ["borrowed-time-axis"]
        | ["borrowed-time-axis", "provisional-date"];
    };

export function borrowedAxis(event: EventStart, scenes: Scenes) {
  let key: string | null = null;
  for (const id of event.linkedSceneIds) {
    const identity = scenes.get(id);
    const axis = identity && timeAxisKey(identity);
    if (!axis) return null;
    const next = temporalTimelineKey(axis);
    if (key !== null && key !== next) return null;
    key = next;
  }
  return key;
}

function startSpan(
  event: ChronicleDateInput,
  calendar: ChronicleCalendar | null,
) {
  if (event.startTime === null || !hasChronicleDate(event)) return null;
  const day = Math.floor(event.startTime);
  // Calendar periods must not fall back to the stored day.
  switch (event.startGranularity) {
    case "month":
      return calendar && monthSpanOf(day, calendar);
    case "year":
      return calendar && yearSpanOf(day, calendar);
    case "season":
      return calendar && seasonSpanOf(day, calendar);
    default:
      return chronicleDateSpan(event, calendar);
  }
}

export function compareStartDates(
  left: ChronicleDateInput,
  right: ChronicleDateInput,
  calendar: ChronicleCalendar | null,
): Order["kind"] {
  const a = startSpan(left, calendar);
  const b = startSpan(right, calendar);
  if (!a || !b) return "undetermined";
  if (a.end <= b.start) return "before";
  if (b.end <= a.start) return "after";
  if (left.startGranularity === "time" && right.startGranularity === "time")
    return "same-instant";
  if (left.startGranularity === "day" && right.startGranularity === "day")
    return "same-day";
  return "undetermined";
}

export function eventTimeAxisOrder(
  left: EventStart,
  right: EventStart,
  scenes: Scenes,
  calendar: ChronicleCalendar | null,
): Order {
  const unknown: Order = { kind: "undetermined", marks: [] };
  const axis = borrowedAxis(left, scenes);
  if (!axis || axis !== borrowedAxis(right, scenes)) return unknown;
  const kind = compareStartDates(left, right, calendar);
  if (kind === "undetermined") return unknown;

  return {
    kind,
    marks:
      left.dateOrigin === "provisional" || right.dateOrigin === "provisional"
        ? ["borrowed-time-axis", "provisional-date"]
        : ["borrowed-time-axis"],
  };
}
