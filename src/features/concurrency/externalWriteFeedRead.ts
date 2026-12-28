import { db } from "@/db/client";
import { changeEvents } from "@/db/schema";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { useExternalWriteStore } from "./externalWriteStore";
import { setUnseenWriteDelivery } from "./keepConflictHold";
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
const deliveredSequences = new Map<string, number>();

/**
 * A new feed (or a stopped one) starts with the whole retry budget and no
 * memory of handled restores.
 */
export function resetFeedReadState(): void {
  deniedPolls = 0;
  clearedRestoreSequence = 0;
  setUnseenWriteDelivery(null);
  deliveredSequences.clear();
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

/** 宛先だけの読み。payload を読まないので、own-data-read にならない。 */
async function fetchExternalRowTargets(
  projectId: string,
  cursor: number,
  sessionId: string,
) {
  const rows = await db
    .select({
      sequence: changeEvents.sequence,
      sessionId: changeEvents.sessionId,
      domain: changeEvents.domain,
      opType: changeEvents.opType,
      entityType: changeEvents.entityType,
      entityId: changeEvents.entityId,
      sceneId: changeEvents.sceneId,
    })
    .from(changeEvents)
    .where(
      and(
        eq(changeEvents.projectId, projectId),
        gt(changeEvents.sequence, cursor),
        ne(changeEvents.sessionId, sessionId),
      ),
    )
    .orderBy(asc(changeEvents.sequence));
  return rows.filter((row) => row.sessionId !== sessionId);
}

export function wasDeliveredDuringKeep(
  document: DocumentKey,
  sequence: number,
) {
  const delivered = deliveredSequences.get(encodeDocumentKey(document));
  return delivered !== undefined && sequence <= delivered;
}

/** 押した時の位置以降で、poll が通り過ぎた、帯の出ない行も拾う。 */
export function startUnseenWriteDelivery(
  projectId: string,
  readCursor: () => number,
  isCurrent: () => boolean,
): void {
  setUnseenWriteDelivery(() => {
    const cursor = readCursor();
    return async (document) => {
      const rows = await fetchExternalRowTargets(
        projectId,
        cursor,
        getRecorderSessionId(),
      );
      if (!isCurrent()) {
        throw new AlreadyNotifiedSaveError("The external write feed changed");
      }
      const key = encodeDocumentKey(document);
      const delivered = deliveredSequences.get(key) ?? 0;
      const unseen = rows
        .filter(
          (row) =>
            row.sequence > delivered && mayRewriteDocument(row, document),
        )
        .at(-1);
      if (!unseen) return;
      deliveredSequences.set(key, unseen.sequence);
      useExternalWriteStore.getState().pushConflict({
        documentKey: document,
        sceneId: document.id,
        domain: unseen.domain,
        opType: unseen.opType,
        entityId: unseen.entityId,
      });
    };
  });
}

type ExternalRowTarget = Awaited<
  ReturnType<typeof fetchExternalRowTargets>
>[number];

/** 書き換えた文書を宛先に持たない操作。どの文書でも書き換えたかもしれないと数える。 */
const UNADDRESSED_OPS = new Set([
  "codex.renamePropagate",
  "codex.renameUndo",
  "project.snapshot.restore",
  "narrative.commit.apply",
  "narrative.commit.undo",
  "narrative.commit.redo",
]);
const SCENE_BODY_DOMAINS = new Set(["editor", "revision", "tree"]);

export function mayRewriteDocument(
  row: ExternalRowTarget,
  document: DocumentKey,
): boolean {
  if (UNADDRESSED_OPS.has(row.opType)) return true;
  switch (document.kind) {
    case "tree":
      return row.sceneId === document.id && SCENE_BODY_DOMAINS.has(row.domain);
    case "codex":
      return document.phaseId === null
        ? row.entityType === "codex_entry" && row.entityId === document.id
        : row.entityType === "phase" && row.entityId === document.phaseId;
    case "snippet":
      return row.entityType === "snippet" && row.entityId === document.id;
    case "chronicle-event":
      return row.entityId === document.id && eventChangesDocumentAggregate(row);
  }
}

export function eventChangesDocumentAggregate(event: {
  entityType: string | null;
  opType: string;
}): boolean {
  return (
    event.entityType === "event" &&
    (event.opType === "event.create" ||
      event.opType === "event.update" ||
      event.opType === "event.participants" ||
      event.opType === "event.delete")
  );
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
