/**
 * U4d「前と同じ扱いにする」の対象判定（問383、問9 ア）。提案一覧の件数、押した時の対象、
 * 件ごとの読み直しは、この関数を同じ形で使う。件数と書いた件数をそろえるため。
 */

/** One candidate of a proposal, with the reasons it was matched for. */
export interface SameBatchCandidate {
  readonly eventId: string;
  readonly reasons: readonly string[];
}

/** What the decision reads from one proposal. The list and the re-read pass the same shape. */
export interface SameBatchStanding {
  /** Not applied yet: an applied or already-satisfied proposal is not a target. */
  readonly unapplied: boolean;
  /** The answer for the current revision ("create-as-new", "skip-as-same", "hold", or null). */
  readonly currentChoice: string | null;
  /** Every candidate of the proposal, not only the rows on screen. */
  readonly candidates: readonly SameBatchCandidate[];
}

/**
 * The one event this proposal is "same as before" with, or null when it is not a target:
 * exactly one candidate was answered "same" before, no candidate was answered "different"
 * (the strict reading: a "different" on any candidate excludes the proposal), and the
 * current revision has no "different" or "same" answer yet.
 */
export function sameAsBeforeEventId(
  standing: SameBatchStanding,
): string | null {
  if (!standing.unapplied) return null;
  if (
    standing.currentChoice === "create-as-new" ||
    standing.currentChoice === "skip-as-same"
  ) {
    return null;
  }
  if (
    standing.candidates.some((candidate) =>
      candidate.reasons.includes("previously-different"),
    )
  ) {
    return null;
  }
  const same = standing.candidates.filter((candidate) =>
    candidate.reasons.includes("previously-same"),
  );
  if (same.length !== 1) return null;
  const [only] = same;
  return only === undefined ? null : only.eventId;
}

/** Whether two lists of candidate numbers hold the same numbers, each once. */
export function sameCandidateIds(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    left.every((id) => right.includes(id))
  );
}

/**
 * The new author-facing lines of U4d (問383 の承認済みの 2 つ、問417 の 2 つ).
 * Kept in one place: change them here if the answer changes. The keys have no
 * English entries, so an English screen shows these Japanese lines.
 */
export const SAME_BATCH_TEXT = {
  button: "前と同じ扱いにする（{{count}}件）",
  description:
    "前に『同じ』と答えた出来事が一つに決まる提案だけを、年表に追加せずに片づけます。",
  written: "{{count}} 件を、前と同じ扱いにして年表に入れずに片づけました。",
  failed: "{{count}} 件は、前と同じ扱いの記録に失敗しました。",
} as const;
