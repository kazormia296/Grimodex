import { db } from "@/db/client";
import { changeEvents } from "@/db/schema";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

export type ChangeEventRow = typeof changeEvents.$inferSelect;

/**
 * The feed reads `change_events` as an own-data-read (O-2). Its D2a refusal is
 * temporary from activation stage 2 to stage 7 (and lasting while
 * unavailable), and the renderer cannot tell them apart, so the poll keeps
 * its cursor and retries for about two minutes (longer than the bounded
 * stages), then stops: a finite retry, never an endless one (Negative (11);
 * DR-DA2B-R5). A new Project open starts it again. A stale tick's refusal
 * (its feed was stopped or replaced meanwhile) is not counted: the poll's
 * catch returns before `noteDeniedPoll` when the tick is no longer
 * authoritative, so it never spends the new feed's budget.
 */
const MAX_DENIED_POLLS = 160;
let deniedPolls = 0;
/** 履歴を消した、作品の復元の通知の sequence の最大。 */
let clearedRestoreSequence = 0;

/**
 * A new feed (or a stopped one) starts with the whole retry budget and no
 * memory of handled restores.
 */
export function resetFeedReadState(): void {
  deniedPolls = 0;
  clearedRestoreSequence = 0;
}

/**
 * ほかの session の作品の復元の通知を読んだら、この窓の「元に戻す・やり直し」の
 * 履歴を全部消す（復元した窓も自分の履歴を消す）。ここに届く行は、ほかの
 * session のもの。同じ行を読み直しても、二度は消さない。
 *
 * 段だけを空にし、再生中の印は変えない。再生中の段は、途中でその印を読む。
 */
export function clearHistoryForRestore(rows: readonly ChangeEventRow[]): void {
  for (const row of rows) {
    if (
      row.opType === "project.snapshot.restore" &&
      row.sequence > clearedRestoreSequence
    ) {
      clearedRestoreSequence = row.sequence;
      useGlobalHistoryStore.getState().duringMove?.invalidate(() => true);
      useGlobalHistoryStore.setState({
        past: [],
        future: [],
        canUndo: false,
        canRedo: false,
      });
    }
  }
}

/** Counts one D2a refusal of a poll and calls `stop` once the budget is spent. */
export function noteDeniedPoll(stop: () => void): void {
  if (++deniedPolls >= MAX_DENIED_POLLS) stop();
}

export async function fetchExternalRows(
  projectId: string,
  cursor: number,
  sessionId: string,
): Promise<ChangeEventRow[]> {
  const rows = await db
    .select()
    .from(changeEvents)
    .where(
      and(
        eq(changeEvents.projectId, projectId),
        gt(changeEvents.sequence, cursor),
        ne(changeEvents.sessionId, sessionId),
      ),
    )
    .orderBy(asc(changeEvents.sequence));
  deniedPolls = 0;
  return rows.filter((row) => row.sessionId !== sessionId);
}
