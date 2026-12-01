import { Temporal } from "temporal-polyfill";

const SQLITE_UTC_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)$/;

/** Read an ISO instant or a UTC timestamp written by SQLite's datetime('now'). */
export function parseStoredInstant(value: string): Temporal.Instant | null {
  try {
    return Temporal.Instant.from(
      value.trim().replace(SQLITE_UTC_TIMESTAMP, "$1T$2Z"),
    );
  } catch {
    return null;
  }
}
