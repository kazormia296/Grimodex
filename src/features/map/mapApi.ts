import { db } from "@/db/client";
import { toast } from "sonner";
import {
  getCurrentProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import { flushQuiescenceParticipantsForScopes } from "@/application/lifecycle/quiescenceParticipants";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  runAuthoritativeMutation,
} from "@/features/concurrency/mutationAuthority";
import { isVersionConflictError } from "@/lib/versionConflict";
import {
  mapBoards,
  mapNodePositions,
  mapAiBranches,
  mapStickies,
  mapEdges,
  mapFrames,
  treeNodes,
  authorshipSpans,
  type MapBoard,
  type NewMapBoard,
  type MapNodePosition,
  type NewMapNodePosition,
  type MapAiBranch,
  type MapSticky,
  type NewMapSticky,
  type MapEdge,
  type NewMapEdge,
  type MapFrame,
  type NewMapFrame,
  type AuthorshipSpan,
  type NewAuthorshipSpan,
} from "@/db/schema";
import { eq, and, or, isNull, isNotNull, inArray, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { generateKeyBetween } from "@/features/tree/fractionalIndex";
import type {
  NodeRefType,
  ShowFlags,
  MapBoardRecord,
  MapNodePositionRecord,
  ColorByAxis,
} from "./types";
import { DEFAULT_SHOW } from "./types";
import { DEFAULT_PALETTE_ID, DEFAULT_COLOR_SLOT } from "@/lib/stickyPalettes";
import { seedAuthorshipMarksJson } from "@/features/attribution/seedAuthorshipMarks";
import { recordChangeEvent } from "@/features/timelapse/recorder";
import { computeDocDiff, type BodyDiff } from "@/features/timelapse/bodyDiff";
import { invoke } from "@/lib/tauri";
import i18next from "@/lib/i18n";
import { scheduleImeExportRefresh } from "@/features/ime/scheduler";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import { notifyCodexRelationsChanged } from "@/features/codex/codexRelationEvents";
import {
  createCanonicalHistoryWriteLease,
  createCanonicalWriteContext,
  type CanonicalHistoryWriteLease,
  type CanonicalWriteContext,
  type CanonicalWriteOrigin,
  type CanonicalWriteReceipt,
} from "@/features/native-writes/writeContext";

/**
 * 執筆タイムラプス: Map 系操作を統一窓口で capture する。drag 中の
 * upsertNodePosition は将来 coalescing (200ms quiet / pointerup) を入れたい
 * が、現状は全 op を逐次記録する (チェーン健全性のみ担保、UI 影響は無視できる
 * 程度を想定)。
 */
export function recordMapEvent(
  opType: string,
  entityId: string | null,
  payload: Record<string, unknown>,
): void {
  recordChangeEvent({
    domain: "map",
    opType,
    entityType: "map",
    entityId,
    payload,
  });
}

export { DEFAULT_SHOW } from "./types";

type MapRowTable =
  | typeof mapBoards
  | typeof mapNodePositions
  | typeof mapStickies
  | typeof mapEdges
  | typeof mapFrames;

/**
 * T (D-12 (a), DR-DA2B-R4): restricted refuses any RETURNING, while these
 * tables (outside the D2a table ledger) still take the plain DML. Run the
 * write, then read the row back by the id the renderer already holds, so the
 * answer is that row (or `undefined` when no row matched, as RETURNING gave).
 */
async function writeThenRead<T extends MapRowTable>(
  write: PromiseLike<unknown>,
  table: T,
  id: string,
): Promise<T["$inferSelect"] | undefined> {
  await write;
  const rows = await db
    .select()
    .from(table as typeof mapBoards)
    .where(eq((table as typeof mapBoards).id, id))
    .limit(1);
  return rows[0];
}

export function createMapWriteContext(
  origin: Exclude<CanonicalWriteOrigin, "ai-apply"> = "human",
  receipt?: CanonicalWriteReceipt,
): CanonicalWriteContext {
  const undoJournalId = receipt?.undoJournalId;
  if (
    (origin === "undo" || origin === "redo") &&
    (!receipt?.maintenanceTransactionId ||
      typeof undoJournalId !== "string" ||
      !undoJournalId)
  ) {
    throw new Error(
      `${origin} Map write requires canonical transaction lineage`,
    );
  }
  return createCanonicalWriteContext(
    origin,
    origin === "undo" || origin === "redo"
      ? {
          originalTransactionId: receipt!.maintenanceTransactionId,
          undoJournalId: undoJournalId as string,
        }
      : undefined,
  );
}

export function createMapHistoryWriteLease(
  origin: "undo" | "redo",
  receipt: CanonicalWriteReceipt,
): CanonicalHistoryWriteLease {
  const undoJournalId = receipt.undoJournalId;
  if (typeof undoJournalId !== "string" || !undoJournalId) {
    throw new Error("Map history write is missing its Undo Journal lineage");
  }
  return createCanonicalHistoryWriteLease(origin, {
    originalTransactionId: receipt.maintenanceTransactionId,
    undoJournalId,
  });
}

export function parseShowConfig(json: string): ShowFlags {
  try {
    const parsed = JSON.parse(json) as Partial<ShowFlags>;
    return { ...DEFAULT_SHOW, ...parsed };
  } catch {
    return { ...DEFAULT_SHOW };
  }
}

export function serializeShowConfig(show: ShowFlags): string {
  return JSON.stringify(show);
}

export type PromoteTargetType = "scene" | "note" | "snippet" | "codex";

/** Sticky IDs that should enter edit mode immediately on first mount. */
export const pendingAutoFocusIds = new Set<string>();

export interface EdgeLabelEditRequest {
  field: "forwardLabel" | "backwardLabel";
}

/** 「user:」を除いた線の ID。選択ごとに別のオブジェクトを置き、同一性で消費する。 */
export const pendingEdgeLabelEdits = new Map<string, EdgeLabelEditRequest>();

// ── Board ──────────────────────────────────────────────────────────────────

export async function listBoards(projectId: string): Promise<MapBoard[]> {
  return db
    .select()
    .from(mapBoards)
    .where(eq(mapBoards.projectId, projectId))
    .orderBy(mapBoards.sortOrder);
}

export async function getMapBoard(
  boardId: string,
): Promise<MapBoard | undefined> {
  const rows = await db
    .select()
    .from(mapBoards)
    .where(eq(mapBoards.id, boardId))
    .limit(1);
  return rows[0];
}

export async function updateMapBoardSettings(
  boardId: string,
  partial: {
    mode?: MapBoardRecord["mode"];
    viewportX?: number;
    viewportY?: number;
    viewportZoom?: number;
    showConfig?: string;
    colorBy?: ColorByAxis;
  },
): Promise<MapBoard | undefined> {
  const now = new Date().toISOString();
  return writeThenRead(
    db
      .update(mapBoards)
      .set({ ...partial, updatedAt: now })
      .where(eq(mapBoards.id, boardId)),
    mapBoards,
    boardId,
  );
}

export async function getOrCreateBoard(projectId: string): Promise<MapBoard> {
  const rows = await db
    .select()
    .from(mapBoards)
    .where(eq(mapBoards.projectId, projectId))
    .orderBy(mapBoards.sortOrder)
    .limit(1);

  if (rows.length > 0) return rows[0];

  const now = new Date().toISOString();
  const id = `${projectId}-main-board`;
  const inserted = writeThenRead(
    db.insert(mapBoards).values({
      id,
      projectId,
      title: "Main",
      sortOrder: 0.0,
      mode: "free",
      viewportX: 0,
      viewportY: 0,
      viewportZoom: 1.0,
      showConfig: "{}",
      colorBy: "none",
      createdAt: now,
      updatedAt: now,
    } satisfies NewMapBoard),
    mapBoards,
    id,
  );
  return (await inserted) as MapBoard;
}

export async function createBoard(
  projectId: string,
  title: string,
): Promise<MapBoard> {
  const existing = await listBoards(projectId);
  const maxOrder = existing.reduce((m, b) => Math.max(m, b.sortOrder), 0);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const inserted = writeThenRead(
    db.insert(mapBoards).values({
      id,
      projectId,
      title,
      sortOrder: maxOrder + 1.0,
      mode: "free",
      viewportX: 0,
      viewportY: 0,
      viewportZoom: 1.0,
      showConfig: "{}",
      colorBy: "none",
      createdAt: now,
      updatedAt: now,
    } satisfies NewMapBoard),
    mapBoards,
    id,
  );
  return (await inserted) as MapBoard;
}

export async function renameBoard(
  id: string,
  title: string,
): Promise<MapBoard | undefined> {
  return writeThenRead(
    db
      .update(mapBoards)
      .set({ title, updatedAt: new Date().toISOString() })
      .where(eq(mapBoards.id, id)),
    mapBoards,
    id,
  );
}

interface CaptureReceipt extends CanonicalWriteReceipt {
  captured: string;
  skippedCount: number;
  missingEdgeCount: number;
  branchFailed: boolean;
}

export interface MapDeletion {
  undo(): Promise<void>;
  redo(): Promise<void>;
}

async function deleteMapRows(
  boardId: string | undefined,
  stickyIds: string[],
  positionIds: string[],
): Promise<MapDeletion> {
  const projectId = getCurrentProjectId();
  const revision = getProjectRevision();
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const whole = !stickyIds.length && !positionIds.length;
  const check = () => {
    if (
      !isCurrentMutationAuthority(authority) ||
      getProjectRevision() !== revision
    )
      throw new Error("version conflict: Map project changed");
  };
  const write = async (context: CanonicalWriteContext, captured?: string) => {
    check();
    const result = await runAuthoritativeMutation(authority, async () => {
      if (!boardId) {
        const table = stickyIds.length ? mapStickies : mapNodePositions;
        const [row] = await db
          .select({ boardId: table.boardId })
          .from(table)
          .where(eq(table.id, stickyIds[0] ?? positionIds[0]));
        if (!row) throw new Error("version conflict: Map target missing");
        boardId = row.boardId;
      }
      if (context.origin !== "undo") {
        const ids = whole
          ? (
              await db
                .select({ id: mapStickies.id })
                .from(mapStickies)
                .where(eq(mapStickies.boardId, boardId))
            ).map((s) => s.id)
          : stickyIds;
        const positions = db
          .select({ id: mapNodePositions.id })
          .from(mapNodePositions)
          .where(
            or(
              inArray(mapNodePositions.stickyId, ids),
              inArray(mapNodePositions.id, positionIds),
            ),
          );
        const edges = await db
          .select({ id: mapEdges.id })
          .from(mapEdges)
          .where(
            whole
              ? eq(mapEdges.boardId, boardId)
              : or(
                  inArray(mapEdges.fromPositionId, positions),
                  inArray(mapEdges.toPositionId, positions),
                ),
          );
        try {
          await flushQuiescenceParticipantsForScopes([
            ...ids.map((entityId) => ({ kind: "map-sticky", entityId })),
            ...edges.flatMap(({ id }) =>
              ["forwardLabel", "backwardLabel"].map((field) => ({
                kind: "map-edge-label",
                entityId: `map-edge-label:user:${id}:${field}`,
              })),
            ),
          ]);
        } catch {
          toast.error(i18next.t("map.history.draftFlushFailed"));
          throw Object.assign(
            new Error("version conflict: Map draft flush failed"),
            {
              historyNoticeHandled: true,
              mapDraftFlushFailed: true,
            },
          );
        }
      }
      check();
      return invoke<CaptureReceipt>("map_write_bundle", {
        payload: {
          ...context,
          projectId,
          boardId,
          kind:
            context.origin === "undo" ? "restore-capture" : "delete-capture",
          ...(captured === undefined
            ? {
                targetType: whole ? "board" : "selection",
                stickyIds,
                positionIds,
              }
            : { captured }),
        },
      });
    });
    check();
    if (result.status === "stale")
      throw new Error("version conflict: Map write suspended");
    return result.value;
  };
  const first = await write(createMapWriteContext());
  if (!first.captured) throw new Error("Map capture unavailable");
  const undo = createMapHistoryWriteLease("undo", first);
  const redo = createMapHistoryWriteLease("redo", first);
  return {
    async undo() {
      const { skippedCount, missingEdgeCount, branchFailed } = await write(
        undo.acquire(),
        first.captured,
      );
      undo.committed();
      if (missingEdgeCount)
        toast.warning(
          i18next.t("map.toast.aiBranchConnectionsMissing", {
            count: missingEdgeCount,
          }),
        );
      if (skippedCount > missingEdgeCount) {
        const notify = branchFailed ? toast.error : toast.warning;
        notify(i18next.t("snapshot.restoreError"), {
          description: i18next.t("trashBin.count", {
            count: skippedCount - missingEdgeCount,
          }),
        });
      }
    },
    async redo() {
      try {
        await write(redo.acquire(), first.captured);
        redo.committed();
      } catch (error) {
        if (
          stickyIds.length &&
          isVersionConflictError(error) &&
          error instanceof Error &&
          !("historyNoticeHandled" in error)
        ) {
          toast.error(i18next.t("map.history.stickyRedoDeleteBlocked"));
          Object.assign(error, { historyNoticeHandled: true });
        }
        throw error;
      }
    },
  };
}

export function deleteBoard(id: string): Promise<MapDeletion> {
  return deleteMapRows(id, [], []);
}

export type BoardEntityCounts = {
  stickies: number;
  aiBranches: number;
  userEdges: number;
  frames: number;
};

export async function countBoardEntities(
  boardId: string,
): Promise<BoardEntityCounts> {
  const [stickiesRows, aiBranchesRows, edgesRows, framesRows] =
    await Promise.all([
      db.select().from(mapStickies).where(eq(mapStickies.boardId, boardId)),
      db.select().from(mapAiBranches).where(eq(mapAiBranches.boardId, boardId)),
      db.select().from(mapEdges).where(eq(mapEdges.boardId, boardId)),
      db.select().from(mapFrames).where(eq(mapFrames.boardId, boardId)),
    ]);
  return {
    stickies: stickiesRows.length,
    aiBranches: aiBranchesRows.length,
    userEdges: edgesRows.length,
    frames: framesRows.length,
  };
}

export async function duplicateBoard(
  sourceId: string,
  projectId: string,
): Promise<MapBoard> {
  const source = await db
    .select()
    .from(mapBoards)
    .where(eq(mapBoards.id, sourceId))
    .limit(1);
  if (!source[0]) throw new Error(`Board ${sourceId} not found`);

  const existing = await listBoards(projectId);
  const maxOrder = existing.reduce((m, b) => Math.max(m, b.sortOrder), 0);
  const now = new Date().toISOString();
  const newBoardId = crypto.randomUUID();

  const boardRow: MapBoard = {
    id: newBoardId,
    projectId,
    title: i18next.t("map.board.duplicateTitle", { title: source[0].title }),
    sortOrder: maxOrder + 1.0,
    mode: source[0].mode,
    viewportX: source[0].viewportX,
    viewportY: source[0].viewportY,
    viewportZoom: source[0].viewportZoom,
    showConfig: source[0].showConfig,
    colorBy: source[0].colorBy,
    createdAt: now,
    updatedAt: now,
  };

  // Copy stickies
  const srcStickies = await db
    .select()
    .from(mapStickies)
    .where(eq(mapStickies.boardId, sourceId));
  const stickyIdMap = new Map<string, string>();
  const stickyRows: NewMapSticky[] = srcStickies.map((s) => {
    const newId = crypto.randomUUID();
    stickyIdMap.set(s.id, newId);
    return {
      ...s,
      id: newId,
      boardId: newBoardId,
      aiBranchId: null,
      sourceChatMessageId: null,
      createdAt: now,
      updatedAt: now,
    };
  });

  // Copy positions
  const srcPositions = await db
    .select()
    .from(mapNodePositions)
    .where(eq(mapNodePositions.boardId, sourceId));
  const posIdMap = new Map<string, string>();
  // AI branch rows themselves are intentionally not copied (stickies are
  // adopted by clearing aiBranchId), so omit their positions as well. Keeping
  // an ai_branch position with a null aiBranchId violates the polymorphic
  // reference invariant and would make the whole duplicate transaction fail.
  const posRows: NewMapNodePosition[] = srcPositions
    .filter((position) => position.nodeRefType !== "ai_branch")
    .map((p) => {
      const newId = crypto.randomUUID();
      posIdMap.set(p.id, newId);
      return {
        ...p,
        id: newId,
        boardId: newBoardId,
        stickyId: p.stickyId ? (stickyIdMap.get(p.stickyId) ?? null) : null,
        aiBranchId: null,
        createdAt: now,
        updatedAt: now,
      };
    });

  // Copy edges (skip any whose endpoints failed to remap)
  const srcEdges = await db
    .select()
    .from(mapEdges)
    .where(eq(mapEdges.boardId, sourceId));
  const edgeRows: NewMapEdge[] = [];
  for (const e of srcEdges) {
    const newFrom = posIdMap.get(e.fromPositionId);
    const newTo = posIdMap.get(e.toPositionId);
    if (!newFrom || !newTo) continue;
    edgeRows.push({
      ...e,
      id: crypto.randomUUID(),
      boardId: newBoardId,
      fromPositionId: newFrom,
      toPositionId: newTo,
      createdAt: now,
      updatedAt: now,
    });
  }

  // Copy frames
  const srcFrames = await db
    .select()
    .from(mapFrames)
    .where(eq(mapFrames.boardId, sourceId));
  const frameRows: NewMapFrame[] = srcFrames.map((f) => ({
    ...f,
    id: crypto.randomUUID(),
    boardId: newBoardId,
    createdAt: now,
    updatedAt: now,
  }));

  // Rust owns the fixed SQL, FK-safe ordering, project checks, and transaction.
  await invoke("map_write_bundle", {
    payload: {
      kind: "create-board",
      ...createMapWriteContext(),
      projectId,
      board: boardRow,
      stickies: stickyRows,
      positions: posRows,
      edges: edgeRows,
      frames: frameRows,
    },
  });

  return boardRow;
}

// ── Node positions ─────────────────────────────────────────────────────────

export async function listNodePositions(
  boardId: string,
): Promise<MapNodePosition[]> {
  return db
    .select()
    .from(mapNodePositions)
    .where(eq(mapNodePositions.boardId, boardId));
}

/** Find an existing position row on a board by one node-ref column.
 *  The redundant isNotNull keeps the generated SQL identical to the
 *  original per-column queries — eq already excludes NULL, do not remove. */
async function findExistingPosition(
  boardId: string,
  column: SQLiteColumn,
  value: string,
): Promise<MapNodePosition | undefined> {
  const rows = await db
    .select()
    .from(mapNodePositions)
    .where(
      and(
        eq(mapNodePositions.boardId, boardId),
        isNotNull(column),
        eq(column, value),
      ),
    )
    .limit(1);
  return rows[0];
}

export async function upsertNodePosition(data: {
  boardId: string;
  nodeRefType: NodeRefType;
  treeNodeId?: string | null;
  codexEntryId?: string | null;
  snippetId?: string | null;
  stickyId?: string | null;
  aiBranchId?: string | null;
  x: number;
  y: number;
}): Promise<MapNodePosition> {
  const now = new Date().toISOString();

  let existing: MapNodePosition | undefined;
  if (data.treeNodeId) {
    existing = await findExistingPosition(
      data.boardId,
      mapNodePositions.treeNodeId,
      data.treeNodeId,
    );
  } else if (data.codexEntryId) {
    existing = await findExistingPosition(
      data.boardId,
      mapNodePositions.codexEntryId,
      data.codexEntryId,
    );
  } else if (data.snippetId) {
    existing = await findExistingPosition(
      data.boardId,
      mapNodePositions.snippetId,
      data.snippetId,
    );
  } else if (data.stickyId) {
    existing = await findExistingPosition(
      data.boardId,
      mapNodePositions.stickyId,
      data.stickyId,
    );
  } else if (data.aiBranchId) {
    existing = await findExistingPosition(
      data.boardId,
      mapNodePositions.aiBranchId,
      data.aiBranchId,
    );
  }

  if (existing) {
    const updated = await writeThenRead(
      db
        .update(mapNodePositions)
        .set({ x: data.x, y: data.y, updatedAt: now })
        .where(eq(mapNodePositions.id, existing.id)),
      mapNodePositions,
      existing.id,
    );
    recordMapEvent("position.move", updated?.id ?? null, {
      boardId: data.boardId,
      x: data.x,
      y: data.y,
      ref: data.nodeRefType,
    });
    return updated as MapNodePosition;
  }

  const id = crypto.randomUUID();
  const insertData: NewMapNodePosition = {
    id,
    boardId: data.boardId,
    nodeRefType: data.nodeRefType,
    treeNodeId: data.treeNodeId ?? null,
    codexEntryId: data.codexEntryId ?? null,
    snippetId: data.snippetId ?? null,
    stickyId: data.stickyId ?? null,
    aiBranchId: data.aiBranchId ?? null,
    x: data.x,
    y: data.y,
    pinned: 0,
    zIndex: 0,
    createdAt: now,
    updatedAt: now,
  };
  const inserted = await writeThenRead(
    db.insert(mapNodePositions).values(insertData),
    mapNodePositions,
    id,
  );
  recordMapEvent("position.create", id, {
    boardId: data.boardId,
    x: data.x,
    y: data.y,
    ref: data.nodeRefType,
  });
  return inserted as MapNodePosition;
}

export async function updateNodePosition(
  id: string,
  update: {
    x?: number;
    y?: number;
    pinned?: number;
    zIndex?: number;
  },
): Promise<MapNodePosition | undefined> {
  const now = new Date().toISOString();
  return writeThenRead(
    db
      .update(mapNodePositions)
      .set({ ...update, updatedAt: now })
      .where(eq(mapNodePositions.id, id)),
    mapNodePositions,
    id,
  );
}

export async function setNodePinned(
  positionId: string,
  pinned: boolean,
): Promise<MapNodePosition | undefined> {
  return updateNodePosition(positionId, { pinned: pinned ? 1 : 0 });
}

export function deleteNodePosition(
  id: string | string[],
  boardId?: string,
): Promise<MapDeletion> {
  const ids = typeof id === "string" ? [id] : id;
  if (!ids.length) throw new Error("Map position selection is empty");
  return deleteMapRows(boardId, [], ids);
}

// ── Stickies ───────────────────────────────────────────────────────────────

/** Extract first 40 chars of plain text from ProseMirror JSON string. */
function extractAllText(bodyJson: string): string {
  try {
    const doc = JSON.parse(bodyJson) as { content?: unknown[] };
    const texts: string[] = [];
    function walk(node: unknown) {
      if (!node || typeof node !== "object") return;
      const n = node as { type?: string; text?: string; content?: unknown[] };
      if (n.type === "text" && n.text) texts.push(n.text);
      else if (n.type === "table") {
        texts.push("(table)");
        return;
      } else if (n.type === "image") {
        texts.push("(image)");
        return;
      }
      if (n.content) for (const child of n.content) walk(child);
    }
    if (doc.content) for (const child of doc.content) walk(child);
    return texts.join("");
  } catch {
    return "";
  }
}

export function extractPreviewText(bodyJson: string): string {
  const full = extractAllText(bodyJson);
  return full.length > 40 ? full.slice(0, 40) + "…" : full;
}

export async function listStickies(boardId: string): Promise<MapSticky[]> {
  return db.select().from(mapStickies).where(eq(mapStickies.boardId, boardId));
}

/** 付箋の作品の印（span）の行。ゴミ箱の控えに入れるため、削除の前に読む。 */
export async function listStickyAuthorshipSpans(stickyId: string) {
  const rows = await db
    .select({
      source: authorshipSpans.source,
      fromPos: authorshipSpans.fromPos,
      toPos: authorshipSpans.toPos,
      model: authorshipSpans.model,
      timestamp: authorshipSpans.timestamp,
      chatMsgId: authorshipSpans.chatMsgId,
      traceId: authorshipSpans.traceId,
    })
    .from(authorshipSpans)
    .where(eq(authorshipSpans.stickyId, stickyId));
  return rows.map((row) => ({
    ...row,
    source: row.source as "human" | "ai" | "unknown",
  }));
}

export async function getSticky(id: string): Promise<MapSticky | undefined> {
  const rows = await db
    .select()
    .from(mapStickies)
    .where(eq(mapStickies.id, id))
    .limit(1);
  return rows[0];
}

export async function createSticky(data: {
  boardId: string;
  x: number;
  y: number;
  paletteId?: string;
  colorSlot?: number;
  title?: string;
  body?: string;
  id?: string;
}): Promise<{ sticky: MapSticky; position: MapNodePosition }> {
  const now = new Date().toISOString();
  const stickyId = data.id ?? crypto.randomUUID();
  const body = data.body ?? '{"type":"doc","content":[]}';
  const previewText = extractPreviewText(body);

  const sticky = (await writeThenRead(
    db.insert(mapStickies).values({
      id: stickyId,
      boardId: data.boardId,
      title: data.title ?? null,
      body,
      previewText: previewText || null,
      paletteId: data.paletteId ?? DEFAULT_PALETTE_ID,
      colorSlot: data.colorSlot ?? DEFAULT_COLOR_SLOT,
      aiBranchId: null,
      sourceChatMessageId: null,
      createdAt: now,
      updatedAt: now,
    } satisfies NewMapSticky),
    mapStickies,
    stickyId,
  )) as MapSticky;

  const position = await upsertNodePosition({
    boardId: data.boardId,
    nodeRefType: "sticky",
    stickyId,
    x: data.x,
    y: data.y,
  });

  recordMapEvent("sticky.create", stickyId, {
    boardId: data.boardId,
    title: data.title ?? null,
  });
  return { sticky, position };
}

export async function updateSticky(
  id: string,
  update: {
    title?: string | null;
    body?: string;
    paletteId?: string;
    colorSlot?: number;
    previewText?: string | null;
  },
): Promise<MapSticky | undefined> {
  const now = new Date().toISOString();
  // body を更新するときだけ、差分記録用に旧 body を 1 件読む (頻度の低い
  // テキスト編集なので追加 SELECT は許容)。
  let beforeBody: string | null | undefined;
  if (update.body !== undefined) {
    const existing = await db
      .select({ body: mapStickies.body })
      .from(mapStickies)
      .where(eq(mapStickies.id, id))
      .limit(1);
    beforeBody = existing[0]?.body;
  }
  const set: Partial<NewMapSticky> = { updatedAt: now };
  if ("title" in update) set.title = update.title ?? null;
  if (update.body !== undefined) {
    set.body = update.body;
    set.previewText = extractPreviewText(update.body) || null;
  }
  if (update.paletteId !== undefined) set.paletteId = update.paletteId;
  if (update.colorSlot !== undefined) set.colorSlot = update.colorSlot;
  const row = await writeThenRead(
    db.update(mapStickies).set(set).where(eq(mapStickies.id, id)),
    mapStickies,
    id,
  );
  // 本文 (body, ProseMirror JSON) の変更差分を timelapse に記録する。
  const diffs: Record<string, BodyDiff> = {};
  if (update.body !== undefined) {
    const d = computeDocDiff(beforeBody ?? "", update.body ?? "");
    if (d) diffs.body = d;
  }
  recordMapEvent("sticky.update", id, {
    fields: Object.keys(update),
    ...(diffs.body ? { diffs } : {}),
  });
  return row;
}

/** `guard` を渡すと、その条件にも合う時だけ消す。event の記録は呼び手が行う。 */
export async function deleteStickyRow(id: string, guard?: SQL): Promise<void> {
  await db.delete(mapStickies).where(and(eq(mapStickies.id, id), guard));
}

export function deleteSticky(
  id: string,
  boardId?: string,
): Promise<MapDeletion> {
  return deleteMapRows(boardId, [id], []);
}

/**
 * 「採用」: AI Branch 由来 Sticky を branch から切り離して通常 Sticky 化する。
 * - aiBranchId を null にする (= branch 所属を解除)。これで derivedStickyCount
 *   から外れ、branch 削除に巻き込まれなくなり、他の Sticky と同じ扱いになる。
 * - branch→sticky の点線エッジ (createAiBranch が永続化したもの) を削除する。
 * - **ai_derived は維持する** (Plan B): 「AI が生成した」出自は採用後も残し、
 *   StickyNode の onCopy 帰属ラベルが "ai" のままになるようにする。本文 JSON の
 *   authorship マークと authorshipSpans 行も触らない。
 *
 * 戻り値は undo (reattachSticky) に必要な情報。aiBranchId が既に null の
 * (= 通常 Sticky / 採用済み) 場合は no-op で removedEdge=null を返す。
 */
export async function adoptSticky(stickyId: string): Promise<{
  sticky: MapSticky;
  previousAiBranchId: string | null;
  removedEdge: MapEdge | null;
}> {
  const [sticky] = await db
    .select()
    .from(mapStickies)
    .where(eq(mapStickies.id, stickyId))
    .limit(1);
  if (!sticky) throw new Error(`Sticky ${stickyId} not found`);

  const branchId = sticky.aiBranchId;
  let removedEdge: MapEdge | null = null;

  if (branchId) {
    // 点線エッジ branchPos → stickyPos を特定して削除する。
    const [stickyPos] = await db
      .select()
      .from(mapNodePositions)
      .where(
        and(
          eq(mapNodePositions.boardId, sticky.boardId),
          eq(mapNodePositions.stickyId, stickyId),
        ),
      )
      .limit(1);
    const [branchPos] = await db
      .select()
      .from(mapNodePositions)
      .where(
        and(
          eq(mapNodePositions.boardId, sticky.boardId),
          eq(mapNodePositions.aiBranchId, branchId),
        ),
      )
      .limit(1);
    if (stickyPos && branchPos) {
      const [edge] = await db
        .select()
        .from(mapEdges)
        .where(
          and(
            eq(mapEdges.fromPositionId, branchPos.id),
            eq(mapEdges.toPositionId, stickyPos.id),
          ),
        )
        .limit(1);
      if (edge) {
        await db.delete(mapEdges).where(eq(mapEdges.id, edge.id));
        removedEdge = edge;
      }
    }
  }

  const now = new Date().toISOString();
  const updated = (await writeThenRead(
    db
      .update(mapStickies)
      .set({ aiBranchId: null, updatedAt: now })
      .where(eq(mapStickies.id, stickyId)),
    mapStickies,
    stickyId,
  )) as MapSticky;
  recordMapEvent("sticky.adopt", stickyId, { branchId });
  return { sticky: updated, previousAiBranchId: branchId, removedEdge };
}

/**
 * `adoptSticky` の逆操作 (undo 用)。aiBranchId を元の branch に戻し、削除済みの
 * 点線エッジを (あれば) 復元する。restoreAiBranchSnapshot の orphan 再リンクと
 * 同型。branch が既に消えている場合 FK 制約で失敗しうるが、採用直後の undo を
 * 想定しているため通常は branch が生きている。
 */
export async function reattachSticky(
  stickyId: string,
  branchId: string,
  edge: MapEdge | null,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .update(mapStickies)
    .set({ aiBranchId: branchId, updatedAt: now })
    .where(eq(mapStickies.id, stickyId));
  if (edge) {
    await db.insert(mapEdges).values(edge).onConflictDoNothing();
  }
  recordMapEvent("sticky.reattach", stickyId, { branchId });
}

/**
 * AI Branch の派生 Sticky を全件「採用」する (一括採用、コンテキストメニュー用)。
 * 各 Sticky を adoptSticky で処理し、undo に必要な結果配列を返す。
 */
export async function adoptAllForBranch(branchId: string): Promise<
  Array<{
    sticky: MapSticky;
    previousAiBranchId: string | null;
    removedEdge: MapEdge | null;
  }>
> {
  const derived = await db
    .select()
    .from(mapStickies)
    .where(eq(mapStickies.aiBranchId, branchId));
  const results: Array<{
    sticky: MapSticky;
    previousAiBranchId: string | null;
    removedEdge: MapEdge | null;
  }> = [];
  for (const s of derived) {
    results.push(await adoptSticky(s.id));
  }
  return results;
}

/**
 * Promote a Sticky to a structured entity (Scene/Note/Snippet/Codex).
 * - Creates the new entity with sticky title + body as content
 * - Updates the map_node_positions row in-place (same ID, new entity reference)
 * - Deletes the sticky
 */
export async function promoteSticky(
  stickyId: string,
  positionId: string,
  targetType: PromoteTargetType,
  options: { projectId: string; codexType?: string },
): Promise<{ newEntityId: string; updatedPosition: MapNodePosition }> {
  const [sticky] = await db
    .select()
    .from(mapStickies)
    .where(eq(mapStickies.id, stickyId))
    .limit(1);
  if (!sticky) throw new Error(`Sticky ${stickyId} not found`);

  const title = sticky.title || "Untitled";
  const body = sticky.body || '{"type":"doc","content":[]}';
  const now = new Date().toISOString();
  const newEntityId = crypto.randomUUID();
  const nodeRefType: NodeRefType = targetType;
  let parentId: string | null = null;
  let sortOrder: string | null = null;
  const codexType =
    targetType === "codex" ? (options.codexType ?? "character") : null;

  if (targetType === "scene" || targetType === "note") {
    // Place under the default chapter if it exists, else at the tree root.
    // The fixed "default-chapter" id only exists in tests/seed data; in a real
    // project it is absent, so inserting with parentId="default-chapter" would
    // violate the tree_nodes.parent_id FK (promotion silently failed). Fall back
    // to null (root) like the tree store's own scene-create path.
    const DEFAULT_CHAPTER_ID = "default-chapter";
    const chapterRows = await db
      .select({ id: treeNodes.id })
      .from(treeNodes)
      .where(
        and(
          eq(treeNodes.id, DEFAULT_CHAPTER_ID),
          eq(treeNodes.projectId, options.projectId),
        ),
      )
      .limit(1);
    parentId = chapterRows.length ? DEFAULT_CHAPTER_ID : null;
    const siblings = await db
      .select()
      .from(treeNodes)
      .where(
        and(
          eq(treeNodes.projectId, options.projectId),
          parentId === null
            ? isNull(treeNodes.parentId)
            : eq(treeNodes.parentId, parentId),
        ),
      );
    const lastKey = siblings.length
      ? siblings.sort((a, b) => (a.sortOrder > b.sortOrder ? 1 : -1)).at(-1)!
          .sortOrder
      : null;
    sortOrder = generateKeyBetween(lastKey, null);
  }

  const isTreeTarget = targetType === "scene" || targetType === "note";
  const treeNodeIdVal = isTreeTarget ? newEntityId : null;
  const codexEntryIdVal = targetType === "codex" ? newEntityId : null;
  const snippetIdVal = targetType === "snippet" ? newEntityId : null;

  // Read the position row up front so the return value can be reconstructed.
  const [existingPos] = await db
    .select()
    .from(mapNodePositions)
    .where(eq(mapNodePositions.id, positionId))
    .limit(1);
  if (!existingPos) throw new Error(`Position ${positionId} not found`);

  await invoke("map_write_bundle", {
    payload: {
      kind: "promote-sticky",
      ...createMapWriteContext(),
      projectId: options.projectId,
      boardId: sticky.boardId,
      targetType,
      newEntityId,
      title,
      body,
      parentId,
      sortOrder,
      codexType,
      positionId,
      stickyId,
      createdAt: now,
      updatedAt: now,
    },
  });
  if (targetType === "codex") {
    scheduleMentionBackfill(options.projectId);
    scheduleImeExportRefresh(options.projectId);
  }

  const updatedPosition: MapNodePosition = {
    ...existingPos,
    nodeRefType,
    treeNodeId: treeNodeIdVal,
    codexEntryId: codexEntryIdVal,
    snippetId: snippetIdVal,
    stickyId: null,
    aiBranchId: null,
    updatedAt: now,
  };

  return { newEntityId, updatedPosition };
}

// ── AI Branches ────────────────────────────────────────────────────────────

export async function listAiBranches(boardId: string): Promise<MapAiBranch[]> {
  return db
    .select()
    .from(mapAiBranches)
    .where(eq(mapAiBranches.boardId, boardId));
}

export type AiBranchCard = {
  title: string;
  body: string;
  /**
   * Verbalized Sampling 有効時のみ: LLM が添えた推定確率 (0〜1, 低いほど珍しい)。
   * カードの並べ替え (珍しい順) に使う一時的な信号で、sticky には永続化しない。
   */
  probability?: number;
};

export async function createAiBranch(
  boardId: string,
  prompt: string,
  seedNodeIds: string[],
  cards: AiBranchCard[],
  options?: {
    sessionId?: string | null;
    model?: string | null;
    spawnX?: number;
    spawnY?: number;
    /**
     * Top-left coordinates for each card, in the same order as `cards`.
     * Caller is expected to compute these via computeAiBranchLayout so it can
     * factor in existing on-board positions. When omitted or length mismatch,
     * falls back to a radial layout around the spawn point (legacy behavior).
     */
    cardPositions?: { x: number; y: number }[];
  },
): Promise<{
  branch: MapAiBranch;
  stickies: MapSticky[];
  positions: MapNodePosition[];
  edges: MapEdge[];
  writeReceipt: CanonicalWriteReceipt;
}> {
  const board = await getMapBoard(boardId);
  if (!board) throw new Error(`Board ${boardId} not found`);
  const now = new Date().toISOString();
  const branchId = crypto.randomUUID();
  const spawnX = options?.spawnX ?? 0;
  const spawnY = options?.spawnY ?? 0;
  const cardPositions =
    options?.cardPositions && options.cardPositions.length === cards.length
      ? options.cardPositions
      : null;

  const branchRow: MapAiBranch = {
    id: branchId,
    boardId,
    prompt,
    seedNodeIds: JSON.stringify(seedNodeIds),
    sessionId: options?.sessionId ?? null,
    model: options?.model ?? null,
    // N4: トークン使用量は ai_usage 台帳 (surface='map_branch') に記録する。
    // この列は読み手の無いレガシー placeholder のため null のまま据え置く。
    tokenUsage: null,
    createdAt: now,
    updatedAt: now,
  };

  // Place branch node at the spawn position
  const branchPosId = crypto.randomUUID();
  const branchPositionRow: MapNodePosition = {
    id: branchPosId,
    boardId,
    nodeRefType: "ai_branch",
    aiBranchId: branchId,
    treeNodeId: null,
    codexEntryId: null,
    snippetId: null,
    stickyId: null,
    x: spawnX,
    y: spawnY,
    pinned: 0,
    zIndex: 0,
    createdAt: now,
    updatedAt: now,
  };

  const stickyRows: MapSticky[] = [];
  const stickyPosRows: MapNodePosition[] = [];
  const edgeRows: MapEdge[] = [];
  const spanRows: NewAuthorshipSpan[] = [];

  const angleStep = cards.length > 0 ? (2 * Math.PI) / cards.length : 0;
  const radius = 280;

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const stickyId = crypto.randomUUID();
    const posId = crypto.randomUUID();
    // Seed the body with "ai" authorship marks so the sticky is self-describing:
    // when a human later edits it, AiEditedPlugin strips the mark from inserted
    // text, leaving per-span provenance that copy serialization carries. The
    // authorshipSpans row below tracks sticky-level provenance for promotion.
    const body = seedAuthorshipMarksJson(
      card.body || '{"type":"doc","content":[]}',
      { source: "ai", timestamp: now, model: options?.model ?? null },
    );
    const previewText = extractPreviewText(body);

    let x: number;
    let y: number;
    if (cardPositions) {
      x = cardPositions[i].x;
      y = cardPositions[i].y;
    } else {
      const angle = angleStep * i - Math.PI / 2;
      x = spawnX + Math.round(radius * Math.cos(angle));
      y = spawnY + Math.round(radius * Math.sin(angle));
    }

    stickyRows.push({
      id: stickyId,
      boardId,
      title: card.title || null,
      body,
      previewText: previewText || null,
      paletteId: DEFAULT_PALETTE_ID,
      colorSlot: DEFAULT_COLOR_SLOT,
      aiBranchId: branchId,
      aiDerived: 1,
      sourceChatMessageId: null,
      createdAt: now,
      updatedAt: now,
    });

    stickyPosRows.push({
      id: posId,
      boardId,
      nodeRefType: "sticky",
      stickyId,
      aiBranchId: null,
      treeNodeId: null,
      codexEntryId: null,
      snippetId: null,
      x,
      y,
      pinned: 0,
      zIndex: 0,
      createdAt: now,
      updatedAt: now,
    });

    // Dashed edge: branch → sticky
    edgeRows.push({
      id: crypto.randomUUID(),
      boardId,
      fromPositionId: branchPosId,
      toPositionId: posId,
      forwardLabel: null,
      backwardLabel: null,
      labels: "[]",
      style: "dashed",
      color: "#888888",
      direction: "forward",
      createdAt: now,
      updatedAt: now,
    });

    // Authorship span covering the full body (use full text, not truncated preview)
    const bodyLen = extractAllText(body).length;
    spanRows.push({
      id: crypto.randomUUID(),
      stickyId,
      nodeId: null,
      codexEntryId: null,
      snippetId: null,
      detailValueId: null,
      fromPos: 0,
      toPos: Math.max(bodyLen, 1),
      source: "ai",
      model: options?.model ?? null,
      timestamp: now,
      chatMsgId: null,
      phaseId: null,
    });
  }

  const writeReceipt = await invoke<CanonicalWriteReceipt>("map_write_bundle", {
    payload: {
      kind: "create-ai-branch",
      ...createMapWriteContext(),
      projectId: board.projectId,
      branch: branchRow,
      branchPosition: branchPositionRow,
      stickies: stickyRows,
      positions: stickyPosRows,
      edges: edgeRows,
      spans: spanRows,
    },
  });

  return {
    branch: branchRow,
    stickies: stickyRows,
    positions: [branchPositionRow, ...stickyPosRows],
    edges: edgeRows,
    writeReceipt,
  };
}

export async function deleteAiBranch(
  id: string,
  context: CanonicalWriteContext = createMapWriteContext(),
): Promise<CanonicalWriteReceipt> {
  const [branch] = await db
    .select()
    .from(mapAiBranches)
    .where(eq(mapAiBranches.id, id))
    .limit(1);
  if (!branch) throw new Error(`AI branch ${id} not found`);
  const board = await getMapBoard(branch.boardId);
  if (!board) throw new Error(`Board ${branch.boardId} not found`);
  return invoke<CanonicalWriteReceipt>("map_write_bundle", {
    payload: {
      kind: "erase-ai-branch",
      ...context,
      projectId: board.projectId,
      branchId: id,
      // The simple delete intentionally leaves derived Stickies behind as
      // orphaned canvas notes. Branch/position/edge cleanup is still owned by
      // the Native aggregate transaction through FK actions.
      spanIds: [],
      stickyPositionIds: [],
      stickyIds: [],
    },
  });
}

export interface AiBranchSnapshot {
  branch: MapAiBranch;
  branchPosition: MapNodePosition;
  stickies: MapSticky[];
  stickyPositions: MapNodePosition[];
  edges: MapEdge[];
  spans: AuthorshipSpan[];
}

/**
 * Capture the full state of an AI branch (branch row + branch position +
 * derived stickies + their positions + connected edges + authorship spans) for
 * Undo/Redo snapshot-restore.
 */
export async function getAiBranchSnapshot(
  id: string,
): Promise<AiBranchSnapshot | null> {
  const branchRows = await db
    .select()
    .from(mapAiBranches)
    .where(eq(mapAiBranches.id, id))
    .limit(1);
  const branch = branchRows[0];
  if (!branch) return null;

  const branchPosRows = await db
    .select()
    .from(mapNodePositions)
    .where(
      and(
        eq(mapNodePositions.boardId, branch.boardId),
        isNotNull(mapNodePositions.aiBranchId),
        eq(mapNodePositions.aiBranchId, id),
      ),
    )
    .limit(1);
  const branchPosition = branchPosRows[0];
  if (!branchPosition) return null;

  const stickies = await db
    .select()
    .from(mapStickies)
    .where(eq(mapStickies.aiBranchId, id));

  const stickyIds = stickies.map((s) => s.id);
  const stickyPositions =
    stickyIds.length > 0
      ? await db
          .select()
          .from(mapNodePositions)
          .where(
            and(
              eq(mapNodePositions.boardId, branch.boardId),
              inArray(mapNodePositions.stickyId, stickyIds),
            ),
          )
      : [];

  const positionIds = [branchPosition.id, ...stickyPositions.map((p) => p.id)];
  const edges = await db
    .select()
    .from(mapEdges)
    .where(
      or(
        inArray(mapEdges.fromPositionId, positionIds),
        inArray(mapEdges.toPositionId, positionIds),
      ),
    );

  const spans =
    stickyIds.length > 0
      ? await db
          .select()
          .from(authorshipSpans)
          .where(inArray(authorshipSpans.stickyId, stickyIds))
      : [];

  return { branch, branchPosition, stickies, stickyPositions, edges, spans };
}

/**
 * Restore the branch and edges whose endpoints still exist. This replays AI
 * branch generation or undoes branch deletion. Existing derived stickies are
 * kept and linked back to the restored branch.
 */
export async function restoreAiBranchSnapshot(
  snapshot: AiBranchSnapshot,
  context: CanonicalWriteContext = createMapWriteContext(),
): Promise<CanonicalWriteReceipt> {
  const board = await getMapBoard(snapshot.branch.boardId);
  if (!board) throw new Error(`Board ${snapshot.branch.boardId} not found`);
  return invoke<CanonicalWriteReceipt>("map_write_bundle", {
    payload: {
      kind: "restore-ai-branch",
      ...context,
      projectId: board.projectId,
      branch: snapshot.branch,
      branchPosition: snapshot.branchPosition,
      stickies: snapshot.stickies,
      positions: snapshot.stickyPositions,
      edges: snapshot.edges,
      spans: snapshot.spans,
    },
  });
}

/**
 * Delete all rows captured in the snapshot. Use as the redo path for a
 * deletion (or the undo path for a creation). Deletes go in reverse FK order.
 */
export async function eraseAiBranchSnapshot(
  snapshot: AiBranchSnapshot,
  context: CanonicalWriteContext = createMapWriteContext(),
  expected?: Pick<AiBranchSnapshot, "stickies" | "edges">,
): Promise<CanonicalWriteReceipt> {
  // mapAiBranches deletion cascades to: branch position (ai_branch_id cascade),
  // and edges connected to that position (position cascade). Stickies' aiBranchId is
  // set null. So we still need to explicitly delete the derived stickies and
  // their positions and authorship spans. All in one tx (was per-row IPCs).
  const spanIds = snapshot.spans.map((s) => s.id);
  const stickyPosIds = snapshot.stickyPositions.map((p) => p.id);
  const stickyIds = snapshot.stickies.map((s) => s.id);
  const board = await getMapBoard(snapshot.branch.boardId);
  if (!board) throw new Error(`Board ${snapshot.branch.boardId} not found`);
  return invoke<CanonicalWriteReceipt>("map_write_bundle", {
    payload: {
      kind: "erase-ai-branch",
      ...context,
      projectId: board.projectId,
      branchId: snapshot.branch.id,
      spanIds,
      stickyPositionIds: stickyPosIds,
      stickyIds,
      ...expected,
    },
  });
}

// ── User edges ─────────────────────────────────────────────────────────────

export async function listUserEdges(boardId: string): Promise<MapEdge[]> {
  return db.select().from(mapEdges).where(eq(mapEdges.boardId, boardId));
}

export async function createUserEdge(data: {
  boardId: string;
  fromPositionId: string;
  toPositionId: string;
  forwardLabel?: string | null;
  backwardLabel?: string | null;
  style?: NewMapEdge["style"];
  color?: string;
  direction?: NewMapEdge["direction"];
  id?: string;
}): Promise<MapEdge> {
  const now = new Date().toISOString();
  const id = data.id ?? crypto.randomUUID();
  const insertData: NewMapEdge = {
    id,
    boardId: data.boardId,
    fromPositionId: data.fromPositionId,
    toPositionId: data.toPositionId,
    forwardLabel: data.forwardLabel ?? null,
    backwardLabel: data.backwardLabel ?? null,
    labels: "[]",
    style: data.style ?? "solid",
    color: data.color ?? "currentColor",
    direction: data.direction ?? "none",
    createdAt: now,
    updatedAt: now,
  };
  const inserted = await writeThenRead(
    db.insert(mapEdges).values(insertData),
    mapEdges,
    id,
  );
  recordMapEvent("edge.create", id, {
    boardId: data.boardId,
    from: data.fromPositionId,
    to: data.toPositionId,
  });
  return inserted as MapEdge;
}

export async function updateUserEdge(
  id: string,
  update: {
    forwardLabel?: string | null;
    backwardLabel?: string | null;
    labels?: string;
    style?: NewMapEdge["style"];
    color?: string;
    direction?: NewMapEdge["direction"];
  },
): Promise<MapEdge | undefined> {
  const now = new Date().toISOString();
  const row = await writeThenRead(
    db
      .update(mapEdges)
      .set({ ...update, updatedAt: now })
      .where(eq(mapEdges.id, id)),
    mapEdges,
    id,
  );
  recordMapEvent("edge.update", id, { fields: Object.keys(update) });
  return row;
}

export async function deleteUserEdge(id: string): Promise<void> {
  await db.delete(mapEdges).where(eq(mapEdges.id, id));
  recordMapEvent("edge.delete", id, {});
}

/**
 * Phase C: Promote a User edge (both ends Codex) to a formal codex_relation.
 * Deletes the user edge after creating the relation (derived edge renders instead).
 */
export async function promoteUserEdgeToCodexRelation(
  edgeId: string,
  projectId: string,
  positions: MapNodePositionRecord[],
): Promise<{ relationId: string } | null> {
  const edges = await db.select().from(mapEdges).where(eq(mapEdges.id, edgeId));
  const edge = edges[0];
  if (!edge) return null;

  const fromPos = positions.find((p) => p.id === edge.fromPositionId);
  const toPos = positions.find((p) => p.id === edge.toPositionId);
  const fromCodexId =
    fromPos?.nodeRefType === "codex" ? fromPos.codexEntryId : null;
  const toCodexId = toPos?.nodeRefType === "codex" ? toPos.codexEntryId : null;
  if (!fromCodexId || !toCodexId) return null;

  const { findCodexRelationByEdgeEndpoints } =
    await import("@/features/codex/codexRelationApi");
  const { slugifyRelationType } =
    await import("@/features/codex/relationExpansion");

  const relationType = slugifyRelationType(edge.forwardLabel);
  const existing = await findCodexRelationByEdgeEndpoints(
    fromCodexId,
    toCodexId,
    relationType,
  );
  const label = edge.forwardLabel?.trim();
  if (!label) {
    throw new Error("A labeled user edge is required for Codex promotion");
  }
  const relationId = existing?.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  await invoke("map_write_bundle", {
    payload: {
      kind: "promote-user-edge-to-codex-relation",
      ...createMapWriteContext(),
      projectId,
      boardId: edge.boardId,
      edgeId,
      relationId,
      fromCodexId,
      toCodexId,
      relationType,
      label,
      reuseExistingRelation: existing !== undefined,
      createdAt: now,
      updatedAt: now,
    },
  });
  if (!existing) {
    notifyCodexRelationsChanged(projectId);
  }
  return { relationId };
}

// ── Frames ─────────────────────────────────────────────────────────────────

export async function listFrames(boardId: string): Promise<MapFrame[]> {
  return db.select().from(mapFrames).where(eq(mapFrames.boardId, boardId));
}

export async function createFrame(data: {
  boardId: string;
  title?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  background?: string;
  borderColor?: string;
  id?: string;
}): Promise<MapFrame> {
  const now = new Date().toISOString();
  const id = data.id ?? crypto.randomUUID();
  const insertData: NewMapFrame = {
    id,
    boardId: data.boardId,
    title: data.title ?? "Frame",
    x: data.x,
    y: data.y,
    width: data.width,
    height: data.height,
    background: data.background ?? "transparent",
    borderColor: data.borderColor ?? "var(--muted-foreground)",
    zIndex: -1,
    createdAt: now,
    updatedAt: now,
  };
  const inserted = await writeThenRead(
    db.insert(mapFrames).values(insertData),
    mapFrames,
    id,
  );
  recordMapEvent("frame.create", id, { boardId: data.boardId });
  return inserted as MapFrame;
}

export async function updateFrame(
  id: string,
  update: {
    title?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    background?: string;
    borderColor?: string;
  },
): Promise<MapFrame | undefined> {
  const now = new Date().toISOString();
  const row = await writeThenRead(
    db
      .update(mapFrames)
      .set({ ...update, updatedAt: now })
      .where(eq(mapFrames.id, id)),
    mapFrames,
    id,
  );
  recordMapEvent("frame.update", id, { fields: Object.keys(update) });
  return row;
}

export async function deleteFrame(id: string): Promise<void> {
  await db.delete(mapFrames).where(eq(mapFrames.id, id));
  recordMapEvent("frame.delete", id, {});
}

/**
 * Promote a Frame to a Codex entry by aggregating contained Sticky bodies.
 * - Stickies whose center (x,y) falls inside the frame bounds are collected
 * - Their titles (if any) become H3 headings; bodies are concatenated
 * - A new Codex entry is created; the frame + its stickies are deleted
 * - A new map_node_positions row is created at the frame center
 */
export async function promoteFrame(
  frameId: string,
  boardId: string,
  options: { projectId: string; codexType?: string },
): Promise<{ newEntityId: string }> {
  const [frame] = await db
    .select()
    .from(mapFrames)
    .where(eq(mapFrames.id, frameId))
    .limit(1);
  if (!frame) throw new Error(`Frame ${frameId} not found`);

  // Find sticky positions within frame bounds
  const allPositions = await db
    .select()
    .from(mapNodePositions)
    .where(
      and(
        eq(mapNodePositions.boardId, boardId),
        isNotNull(mapNodePositions.stickyId),
      ),
    );

  // Use center of sticky node (fixed width 240px, approximate height 80px)
  const STICKY_HALF_W = 120;
  const STICKY_HALF_H = 40;
  const insidePositions = allPositions.filter(
    (p) =>
      p.x + STICKY_HALF_W >= frame.x &&
      p.x + STICKY_HALF_W <= frame.x + frame.width &&
      p.y + STICKY_HALF_H >= frame.y &&
      p.y + STICKY_HALF_H <= frame.y + frame.height,
  );

  // Load sticky bodies
  const insideStickyIds = insidePositions
    .map((p) => p.stickyId)
    .filter(Boolean) as string[];

  const insideStickies =
    insideStickyIds.length > 0
      ? await db
          .select()
          .from(mapStickies)
          .where(inArray(mapStickies.id, insideStickyIds))
      : [];

  // Build merged ProseMirror JSON
  const mergedContent: unknown[] = [];
  for (const sticky of insideStickies) {
    if (sticky.title) {
      mergedContent.push({
        type: "heading",
        attrs: { level: 3 },
        content: [{ type: "text", text: sticky.title }],
      });
    }
    try {
      const doc = JSON.parse(sticky.body) as { content?: unknown[] };
      if (doc.content) mergedContent.push(...doc.content);
    } catch {
      // ignore malformed body
    }
  }

  const now = new Date().toISOString();
  const codexId = crypto.randomUUID();
  const positionId = crypto.randomUUID();
  const codexType = options.codexType ?? "lore";

  await invoke("map_write_bundle", {
    payload: {
      kind: "extract-frame-to-codex",
      ...createMapWriteContext(),
      projectId: options.projectId,
      boardId,
      codexId,
      codexType,
      title: frame.title || "Untitled",
      content: JSON.stringify({ type: "doc", content: mergedContent }),
      frameId,
      stickyIds: insideStickyIds,
      positions: [
        {
          id: positionId,
          boardId,
          nodeRefType: "codex",
          treeNodeId: null,
          codexEntryId: codexId,
          snippetId: null,
          stickyId: null,
          aiBranchId: null,
          x: frame.x + frame.width / 2,
          y: frame.y + frame.height / 2,
          pinned: 0,
          zIndex: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
  });
  scheduleMentionBackfill(options.projectId);
  scheduleImeExportRefresh(options.projectId);

  return { newEntityId: codexId };
}
