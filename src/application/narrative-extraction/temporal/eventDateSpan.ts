import {
  type ChronicleDateInput,
  chronicleDateSpan,
  hasChronicleDate,
  monthSpanOf,
  seasonSpanOf,
  yearSpanOf,
} from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import type { ChronicleCalendar } from "@/features/chronicle/chronicleTime";

export function startSpan(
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
