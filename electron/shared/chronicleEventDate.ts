export const CHRONICLE_EVENT_DATE_REQUIRED =
  "CHRONICLE_EVENT_DATE_REQUIRED: dates must match their granularities. To create an undated event, omit both dates and minutes. An update cannot clear the start date.";

/** 日付なしの作成だけ、確度の省略を「不明」とする。日付の検証は別に行う。 */
export function defaultEventCreatePrecision(input: {
  startTime?: unknown;
  startGranularity?: unknown;
}) {
  return input.startTime == null &&
    (input.startGranularity === undefined || input.startGranularity === "none")
    ? "unknown"
    : "exact";
}

/** A dated start permits a supplied end day to be discarded by explicit `none`. */
export function validEventCreateDates(input: Record<string, unknown>): boolean {
  const {
    startTime,
    endTime,
    startMinute,
    endMinute,
    startGranularity,
    endGranularity,
  } = input;
  const validEndpoint = (
    day: unknown,
    minute: unknown,
    unit: unknown,
    isEnd = false,
  ) => {
    if (day == null)
      return minute == null && (unit === undefined || unit === "none");
    return (
      Number.isFinite(day) &&
      (isEnd || unit !== "none") &&
      (minute == null ? unit !== "time" : Number.isFinite(minute))
    );
  };
  return (
    (startTime != null || endTime == null) &&
    validEndpoint(startTime, startMinute, startGranularity) &&
    validEndpoint(endTime, endMinute, endGranularity, true)
  );
}
