import {
  and,
  eq,
  inArray,
  not,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { toast } from "sonner";
import { flushQuiescenceParticipantsForScopes } from "@/application/lifecycle/quiescenceParticipants";
import { db } from "@/db/client";
import {
  mapEdges,
  mapNodePositions,
  mapStickies,
  type MapEdge,
  type MapSticky,
} from "@/db/schema";
import type {
  CanonicalHistoryWriteLease,
  CanonicalWriteContext,
} from "@/features/native-writes/writeContext";
import i18next from "@/lib/i18n";
import { isVersionConflictError } from "@/lib/versionConflict";
import {
  useGlobalHistoryStore,
  type HistoryCommand,
} from "@/store/globalHistoryStore";
import {
  eraseAiBranchSnapshot,
  deleteStickyRow,
  getSticky,
  listUserEdges,
  recordMapEvent,
  restoreAiBranchSnapshot,
  type AiBranchSnapshot,
} from "./mapApi";

type Notice =
  | "stickyCreateBlocked"
  | "stickyRedoDeleteBlocked"
  | "aiBranchUndoBlocked"
  | "aiBranchRedoDeleteBlocked";

class MapDeletionConflict extends Error {
  readonly historyNoticeHandled = true;

  constructor(readonly notice: Notice | "draftFlushFailed") {
    super("version conflict: Map history deletion blocked");
  }
}

function refuse(notice: MapDeletionConflict["notice"]): never {
  toast.error(i18next.t(`map.history.${notice}`));
  throw new MapDeletionConflict(notice);
}

export function pushMapDeletionHistory(command: HistoryCommand): void {
  const wrap = (replay: HistoryCommand["undo"]) => async () => {
    entry.retainOnVersionConflict = false;
    try {
      await replay();
    } catch (err) {
      entry.retainOnVersionConflict =
        (err instanceof MapDeletionConflict &&
          err.notice === "draftFlushFailed") ||
        (err instanceof Error && "mapDraftFlushFailed" in err);
      throw err;
    }
  };
  const entry: HistoryCommand = {
    ...command,
    undo: wrap(command.undo),
    redo: wrap(command.redo),
  };
  useGlobalHistoryStore.getState().push(entry);
}

async function flushDeletionDrafts(
  stickyIds: string[],
  branchId?: string,
): Promise<void> {
  const edges = await connectedEdges(stickyIds, { branchId });
  try {
    await flushQuiescenceParticipantsForScopes([
      ...stickyIds.map((entityId) => ({ kind: "map-sticky", entityId })),
      ...edges.flatMap(({ id }) =>
        ["forwardLabel", "backwardLabel"].map((field) => ({
          kind: "map-edge-label",
          entityId: `map-edge-label:user:${id}:${field}`,
        })),
      ),
    ]);
  } catch {
    refuse("draftFlushFailed");
  }
}

function isEmptyBody(value: unknown, root = true): boolean {
  if (!value || typeof value !== "object") return false;
  const { type, text, content } = value as Record<string, unknown>;
  if (text !== undefined && text !== "") return false;
  if (!(root && type === "doc") && type !== "paragraph" && type !== "text")
    return false;
  return (
    content === undefined ||
    (Array.isArray(content) &&
      content.every((child) => isEmptyBody(child, false)))
  );
}

function sameBody(before: string, current: string): boolean {
  if (before === current) return true;
  try {
    const a: unknown = JSON.parse(before);
    const b: unknown = JSON.parse(current);
    return (isEmptyBody(a) && isEmptyBody(b)) || sameJson(a, b);
  } catch {
    return false;
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const entries = Object.entries(a);
  const other = b as Record<string, unknown>;
  return (
    entries.length === Object.keys(other).length &&
    entries.every(
      ([key, value]) =>
        Object.hasOwn(other, key) && sameJson(value, other[key]),
    )
  );
}

function sameSticky(before: MapSticky, current: MapSticky): boolean {
  return (
    (before.title ?? "") === (current.title ?? "") &&
    sameBody(before.body, current.body)
  );
}

function connectedEdges(
  stickyIds: string[],
  { branchId, extra }: { branchId?: string; extra?: SQL } = {},
) {
  const liveStickyIds =
    branchId === undefined
      ? stickyIds
      : db
          .select({ id: mapStickies.id })
          .from(mapStickies)
          .where(
            and(
              inArray(mapStickies.id, stickyIds),
              eq(mapStickies.aiBranchId, branchId),
            ),
          );
  const positions = db
    .select({ id: mapNodePositions.id })
    .from(mapNodePositions)
    .where(
      or(
        inArray(mapNodePositions.stickyId, liveStickyIds),
        branchId === undefined
          ? undefined
          : eq(mapNodePositions.aiBranchId, branchId),
      ),
    );
  return db
    .select()
    .from(mapEdges)
    .where(
      and(
        extra,
        or(
          inArray(mapEdges.fromPositionId, positions),
          inArray(mapEdges.toPositionId, positions),
        ),
      ),
    );
}

function sameEdgeLabels(before: MapEdge, current: MapEdge): boolean {
  return (
    before.forwardLabel === current.forwardLabel &&
    before.backwardLabel === current.backwardLabel
  );
}

export async function deleteStickyForHistory(
  before: MapSticky,
  notice: Extract<Notice, "stickyCreateBlocked" | "stickyRedoDeleteBlocked">,
  ownEdge?: MapEdge,
): Promise<void> {
  await flushDeletionDrafts([before.id]);
  const current = await getSticky(before.id);
  if (!current) return;
  const edges = await connectedEdges([before.id]);
  if (
    !sameSticky(before, current) ||
    edges.some(
      (edge) =>
        !ownEdge || edge.id !== ownEdge.id || !sameEdgeLabels(ownEdge, edge),
    )
  )
    refuse(notice);

  const allowedEdge =
    ownEdge &&
    and(
      eq(mapEdges.id, ownEdge.id),
      sql`${mapEdges.forwardLabel} IS ${ownEdge.forwardLabel}`,
      sql`${mapEdges.backwardLabel} IS ${ownEdge.backwardLabel}`,
    );
  await deleteStickyRow(
    current.id,
    and(
      sql`${mapStickies.title} IS ${current.title}`,
      eq(mapStickies.body, current.body),
      notExists(
        connectedEdges([before.id], {
          extra: allowedEdge ? not(allowedEdge) : undefined,
        }),
      ),
    ),
  );
  if (await getSticky(before.id)) refuse(notice);

  if (ownEdge) recordMapEvent("edge.delete", ownEdge.id, {});
  recordMapEvent("sticky.delete", before.id, {});
}

type BranchExpectation = Pick<AiBranchSnapshot, "stickies" | "edges">;

// A retry after an unknown outcome must send the same payload as the first call.
const attemptedErases = new WeakMap<CanonicalWriteContext, BranchExpectation>();

export async function eraseAiBranchForHistory(
  snapshot: AiBranchSnapshot,
  context: CanonicalWriteContext,
  notice: Exclude<Notice, "stickyCreateBlocked">,
): Promise<Set<string>> {
  const branchId = snapshot.branch.id;
  await flushDeletionDrafts(
    snapshot.stickies.map((sticky) => sticky.id),
    branchId,
  );
  let expected = attemptedErases.get(context);
  if (!expected) {
    const stickies: MapSticky[] = [];
    for (const before of snapshot.stickies) {
      const current = await getSticky(before.id);
      if (current?.aiBranchId !== branchId) continue;
      if (!sameSticky(before, current)) refuse(notice);
      stickies.push(current);
    }
    const edges = await connectedEdges(
      stickies.map((sticky) => sticky.id),
      { branchId },
    );
    const capturedEdges = new Map(
      snapshot.edges.map((edge) => [edge.id, edge]),
    );
    if (
      edges.some((edge) => {
        const captured = capturedEdges.get(edge.id);
        return !captured || !sameEdgeLabels(captured, edge);
      })
    )
      refuse(notice);
    expected = { stickies, edges };
    attemptedErases.set(context, expected);
  }

  try {
    await eraseAiBranchSnapshot(snapshot, context, expected);
  } catch (err) {
    if (isVersionConflictError(err)) refuse(notice);
    throw err;
  }
  // Rust removes exactly the stickies that are still in the branch.
  return new Set(expected.stickies.map((sticky) => sticky.id));
}

export async function deleteAiBranchForHistory(
  snapshot: AiBranchSnapshot,
  context: CanonicalWriteContext,
): Promise<void> {
  await eraseAiBranchForHistory(
    { ...snapshot, stickies: [], stickyPositions: [], spans: [] },
    context,
    "aiBranchRedoDeleteBlocked",
  );
}

export async function restoreAiBranchForHistory(
  snapshot: AiBranchSnapshot,
  lease: CanonicalHistoryWriteLease,
): Promise<{ edges: MapEdge[] | null; missingEdgeCount: number }> {
  await restoreAiBranchSnapshot(snapshot, lease.acquire());
  lease.committed();
  // A failed readback must not invalidate an already committed replay.
  const saved = await listUserEdges(snapshot.branch.boardId).catch(() => null);
  if (saved === null) return { edges: null, missingEdgeCount: 0 };
  const capturedIds = new Set(snapshot.edges.map((edge) => edge.id));
  const edges = saved.filter((edge) => capturedIds.has(edge.id));
  return { edges, missingEdgeCount: capturedIds.size - edges.length };
}
