export const CHRONICLE_EVENT_DATE_REQUIRED =
  "CHRONICLE_EVENT_DATE_REQUIRED: dates must match their granularities. To create an undated event, omit both dates and minutes. An update cannot clear the start date.";

/** Check both endpoints before coercion can discard a supplied day or minute. */
export function validEventCreateDates(input: Record<string, unknown>): boolean {
  const {
    startTime,
    endTime,
    startMinute,
    endMinute,
    startGranularity,
    endGranularity,
  } = input;
  const validEndpoint = (day: unknown, minute: unknown, unit: unknown) => {
    if (day == null)
      return minute == null && (unit === undefined || unit === "none");
    return (
      Number.isFinite(day) &&
      unit !== "none" &&
      (minute == null ? unit !== "time" : Number.isFinite(minute))
    );
  };
  return (
    (startTime != null || endTime == null) &&
    validEndpoint(startTime, startMinute, startGranularity) &&
    validEndpoint(endTime, endMinute, endGranularity)
  );
}
