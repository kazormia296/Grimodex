import { db } from "@/db/client";
import { treeNodes } from "@/db/schema";
import { eq, and, isNull, isNotNull, inArray } from "drizzle-orm";
import { buildUnplacedBeatPreview } from "@/features/editor/beat/unplacedBeatPreview";
import { extractPlacedBeatPreviewFromString } from "@/features/editor/beat/placedBeatPreview";
import { handOffSceneVersion } from "@/features/editor/sceneVersionHandoff";
import { finishBeatDrafts } from "@/features/matrix/beatDraft";
import {
  trackSceneContentWrite,
  awaitPendingSceneContentWrite,
  awaitPendingSceneWriteStrict,
  serializeSceneWrite,
} from "@/features/tree/pendingSceneWrites";
import { debugLog, rootCause } from "@/lib/debugLog";
import { invoke } from "@/lib/tauri";
import {
  SCENE_DATE_COLUMNS,
  sameSceneDateColumn,
  type SceneDateColumns,
} from "./sceneDateColumns";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  nextTreeNodeMutationTimestamp,
  publishTreeNodeMutation,
} from "@/lib/treeNodeMutationRegistry";
import type { ProjectNarrativeSourceRow } from "@/features/narrative-extraction/source/types";
import type { WorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  createCanonicalHistoryWriteLease,
  createCanonicalWriteContext,
  type CanonicalHistoryWriteLease,
  type CanonicalWriteContext,
  type CanonicalWriteLineage,
  type CanonicalWriteOrigin,
  type CanonicalWriteReceipt,
} from "@/features/native-writes/writeContext";
import type {
  LinkRestoreResult,
  LinkSnapshot,
} from "@/../electron/shared/ipcContract";
import {
  runOrdinaryTimelapseBodyReplacement,
  runTimelapseBodyWrite,
  runOrdinaryTimelapseMutation,
  type TimelapseDocumentIdentity,
} from "@/features/timelapse/bodyWriteMode";
import { runScanStagingMutation } from "@/features/concurrency/mutationAuthority";
import type {
  TimelapseCoverageProof,
  TimelapseDocumentRef,
} from "@/features/timelapse/documentCoverage";

const historyWriteLeases = new WeakMap<
  CanonicalWriteReceipt,
  Partial<Record<"undo" | "redo", CanonicalHistoryWriteLease>>
>();
const activeHistoryWriteContexts = new WeakMap<
  CanonicalWriteContext,
  CanonicalHistoryWriteLease
>();

function commitHistoryWriteContext(context: CanonicalWriteContext): void {
  const lease = activeHistoryWriteContexts.get(context);
  if (!lease) return;
  lease.committed();
  activeHistoryWriteContexts.delete(context);
}

function publishPersistedTreeNodeMutation(
  persisted:
    | { id: string; projectId: string; updatedAt: string }
    | null
    | undefined,
  workspaceIdentity: WorkspaceIdentity | null,
): void {
  if (!persisted) return;
  publishTreeNodeMutation({
    workspacePath: workspaceIdentity?.path ?? null,
    workspaceOpenRevision: workspaceIdentity?.openRevision ?? null,
    projectId: persisted.projectId,
    nodeId: persisted.id,
    updatedAt: persisted.updatedAt,
  });
}

/**
 * Derive `unplaced_beat_preview` from a serialized `unplacedBeatsDoc` JSON
 * array string. Centralised here so every writer of `unplaced_beats_doc` keeps
 * the cache in sync without callers having to remember.
 */
function deriveUnplacedPreview(unplacedBeatsDoc: string) {
  try {
    const parsed: unknown = JSON.parse(unplacedBeatsDoc);
    return buildUnplacedBeatPreview(Array.isArray(parsed) ? parsed : []);
  } catch {
    return buildUnplacedBeatPreview([]);
  }
}

function derivePlacedPreview(contentJsonStr: string): string | null {
  const out = extractPlacedBeatPreviewFromString(contentJsonStr);
  return out === "[]" ? null : out;
}

export type TreeNode = typeof treeNodes.$inferSelect;
export type NewTreeNode = typeof treeNodes.$inferInsert;
export type NodeType = "folder" | "scene" | "note";

type TreeNodeExpectedFields = Partial<
  Record<"title" | "synopsis" | "intent", string | null>
>;

/** 取り消し・やり直しの間に、同じ場面の日付が別の所で変わっていた。 */
function sceneDateHistoryConflict(id: string, reason: string): Error {
  // 本文の衝突ではないので、帯と読み直しを出さない。
  return Object.assign(
    new Error(
      `TREE_NODE_VERSION_MISMATCH: node '${id}' version conflict; ${reason}`,
    ),
    { historyConflictSurfaceSkipped: true },
  );
}

function assertSceneDateUnchanged(
  current: TreeNode,
  expected: SceneDateColumns,
): void {
  const changed = SCENE_DATE_COLUMNS.find(
    (key) => key in expected && !sameSceneDateColumn(current, expected, key),
  );
  if (changed) {
    throw sceneDateHistoryConflict(
      current.id,
      `expected field '${changed}' differs`,
    );
  }
}

type SceneBeatsTarget = {
  liveSceneFileBacked: boolean;
  sceneIncarnationId: string;
};

export interface TreeNodeUpdateOptions {
  writeContext?: CanonicalWriteContext;
  expectedFields?: TreeNodeExpectedFields;
  /** 日付の取り消し・やり直しで、書く前の保存済みの値がこれと違えば版の衝突として止める。 */
  expectedSceneDate?: SceneDateColumns;
  /** Permit only a draft that was queued before lifecycle quiescence. */
  preexistingDraft?: boolean;
}

export type TreeNodeWriteResult = TreeNode &
  LinkRestoreResult & {
    __writeReceipt?: CanonicalWriteReceipt;
  };

function hideTreeWriteReceipt(
  result: TreeNodeWriteResult,
): TreeNodeWriteResult {
  const receipt = result.__writeReceipt;
  if (!receipt) return result;
  delete result.__writeReceipt;
  Object.defineProperty(result, "__writeReceipt", {
    value: receipt,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  return result;
}

type LegacyTreeRestoreWriteContext = {
  requestId: string;
  sessionId: string;
  eventUid: string;
  timestamp: number;
  origin: "restore";
  sourceDomain: "revision";
  opType: "content.restore";
};

function isLegacyTreeRestoreWriteContext(
  value: CanonicalWriteContext | LegacyTreeRestoreWriteContext,
): value is LegacyTreeRestoreWriteContext {
  return "sourceDomain" in value;
}

export function treeWriteReceipt(
  result: TreeNodeWriteResult | CanonicalWriteReceipt | null | undefined,
): CanonicalWriteReceipt | undefined {
  if (!result) return undefined;
  const candidate: CanonicalWriteReceipt | undefined =
    "__writeReceipt" in result
      ? result.__writeReceipt
      : "changeEventUid" in result && "maintenanceTransactionId" in result
        ? result
        : undefined;
  if (
    typeof candidate?.changeEventUid !== "string" ||
    typeof candidate.maintenanceTransactionId !== "string"
  ) {
    return undefined;
  }
  return candidate;
}

export function historyWriteContext(
  origin: Extract<CanonicalWriteOrigin, "undo" | "redo">,
  receipt: CanonicalWriteReceipt | undefined,
): CanonicalWriteContext {
  const undoJournalId = receipt?.undoJournalId;
  if (!receipt || typeof undoJournalId !== "string" || !undoJournalId) {
    throw new Error("Tree history write is missing its Undo Journal lineage");
  }
  const lineage: CanonicalWriteLineage = {
    originalTransactionId: receipt.maintenanceTransactionId,
    undoJournalId,
  };
  let leases = historyWriteLeases.get(receipt);
  if (!leases) {
    leases = {};
    historyWriteLeases.set(receipt, leases);
  }
  const lease =
    leases[origin] ??
    (leases[origin] = createCanonicalHistoryWriteLease(origin, lineage));
  const context = lease.acquire();
  activeHistoryWriteContexts.set(context, lease);
  return context;
}

/**
 * list 系 (listNodes / listAllNodes) の軽量行 (H4 projection)。
 * 重い本文列 content / unplacedBeatsDoc の 2 列だけを除外し、preview キャッシュ
 * や charCount 等のメタ列は全部残す。本文が要る呼び出し元は
 * loadSceneContent / loadSceneContents / loadSceneFull / listNoteContents で
 * 別途ロードする。
 */
export type TreeNodeLite = Omit<TreeNode, "content" | "unplacedBeatsDoc">;

// listNodes / listAllNodes 用の明示 projection。satisfies で TreeNodeLite との
// 列ずれ (漏れ・余剰 = content/unplacedBeatsDoc の混入) をコンパイル時に検出する。
// 関数にしているのは、@/db/schema を部分 mock するテストがこのモジュールを
// import しただけで treeNodes 参照 (undefined.id) で落ちないようにするため。
const treeNodeLiteColumns = () =>
  ({
    id: treeNodes.id,
    projectId: treeNodes.projectId,
    parentId: treeNodes.parentId,
    nodeType: treeNodes.nodeType,
    title: treeNodes.title,
    synopsis: treeNodes.synopsis,
    intent: treeNodes.intent,
    sortOrder: treeNodes.sortOrder,
    storyTimeOrder: treeNodes.storyTimeOrder,
    storyTimeLabel: treeNodes.storyTimeLabel,
    povCharacterId: treeNodes.povCharacterId,
    locationId: treeNodes.locationId,
    chronicleStartTime: treeNodes.chronicleStartTime,
    chronicleStartMinute: treeNodes.chronicleStartMinute,
    chronicleStartGranularity: treeNodes.chronicleStartGranularity,
    chronicleEndTime: treeNodes.chronicleEndTime,
    chronicleEndMinute: treeNodes.chronicleEndMinute,
    chronicleEndGranularity: treeNodes.chronicleEndGranularity,
    chroniclePrecision: treeNodes.chroniclePrecision,
    status: treeNodes.status,
    charCount: treeNodes.charCount,
    unplacedBeatPreview: treeNodes.unplacedBeatPreview,
    placedBeatPreview: treeNodes.placedBeatPreview,
    sourceUri: treeNodes.sourceUri,
    sourceMtime: treeNodes.sourceMtime,
    archivedAt: treeNodes.archivedAt,
    contextMode: treeNodes.contextMode,
    aliases: treeNodes.aliases,
    excludedAliases: treeNodes.excludedAliases,
    createdAt: treeNodes.createdAt,
    updatedAt: treeNodes.updatedAt,
    version: treeNodes.version,
  }) satisfies { [K in keyof TreeNodeLite]: (typeof treeNodes)[K] };

export async function listNodes(
  projectId: string,
  parentId?: string | null,
): Promise<TreeNodeLite[]> {
  const notArchived = isNull(treeNodes.archivedAt);
  if (parentId !== undefined) {
    if (parentId === null) {
      return db
        .select(treeNodeLiteColumns())
        .from(treeNodes)
        .where(
          and(
            eq(treeNodes.projectId, projectId),
            isNull(treeNodes.parentId),
            notArchived,
          ),
        );
    }
    return db
      .select(treeNodeLiteColumns())
      .from(treeNodes)
      .where(
        and(
          eq(treeNodes.projectId, projectId),
          eq(treeNodes.parentId, parentId),
          notArchived,
        ),
      );
  }
  return db
    .select(treeNodeLiteColumns())
    .from(treeNodes)
    .where(and(eq(treeNodes.projectId, projectId), notArchived));
}

export async function listArchivedScenes(projectId: string) {
  return db
    .select({
      id: treeNodes.id,
      title: treeNodes.title,
      sourceUri: treeNodes.sourceUri,
      archivedAt: treeNodes.archivedAt,
    })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, projectId),
        eq(treeNodes.nodeType, "scene"),
        isNotNull(treeNodes.archivedAt),
        isNotNull(treeNodes.sourceUri),
      ),
    )
    .orderBy(treeNodes.sourceUri, treeNodes.id);
}

/** Includes archived nodes — for external mount reconciliation only. */
export async function listAllNodes(projectId: string): Promise<TreeNodeLite[]> {
  return db
    .select(treeNodeLiteColumns())
    .from(treeNodes)
    .where(eq(treeNodes.projectId, projectId));
}

/**
 * note ノードの本文だけを id → content の Map で返す。
 * listNodes が content を引かなくなった (H4) ため、tree ロード時はこれを
 * ペアで呼んで note にだけ本文をマージする (scene 本文は store に載せない
 * 不変条件はそのまま)。note は通常少数なので追加往復のコストは小さい。
 */
export async function listNoteContents(
  projectId: string,
): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: treeNodes.id, content: treeNodes.content })
    .from(treeNodes)
    .where(
      and(eq(treeNodes.projectId, projectId), eq(treeNodes.nodeType, "note")),
    );
  const out = new Map<string, string>();
  for (const r of rows) out.set(r.id, r.content ?? "");
  return out;
}

export async function listProjectSceneDocuments(
  projectId: string,
): Promise<Array<{ id: string; title: string; content: string | null }>> {
  return db
    .select({
      id: treeNodes.id,
      title: treeNodes.title,
      content: treeNodes.content,
    })
    .from(treeNodes)
    .where(
      and(eq(treeNodes.projectId, projectId), eq(treeNodes.nodeType, "scene")),
    );
}

/**
 * Load the persisted Scene rows used to build an immutable narrative corpus.
 *
 * The caller supplies the already-resolved DFS order. One Project-scoped
 * SELECT provides a single SQLite statement snapshot and the function fails
 * closed instead of splitting a corpus above its safe parameter bound.
 * `sortOrder` is only meaningful among siblings, so requested rows are
 * reassembled against the input order here. Missing, foreign-Project,
 * non-Scene, and archived IDs are omitted.
 */
export async function loadProjectNarrativeSourceRows(
  projectId: string,
  orderedSceneIds: readonly string[],
): Promise<ProjectNarrativeSourceRow[]> {
  if (orderedSceneIds.length === 0) return [];
  // Keep one statement below SQLite's historical 999-bound-variable limit.
  // Larger corpora fail closed until the native snapshot reader lands.
  const MAX_SINGLE_SNAPSHOT_SCENES = 900;
  if (orderedSceneIds.length > MAX_SINGLE_SNAPSHOT_SCENES) {
    throw new RangeError(
      `Narrative corpus exceeds the ${MAX_SINGLE_SNAPSHOT_SCENES}-Scene single-read limit`,
    );
  }

  await Promise.all(
    orderedSceneIds.map((sceneId) => awaitPendingSceneWriteStrict(sceneId)),
  );

  const rows = await db
    .select({
      nodeId: treeNodes.id,
      parentId: treeNodes.parentId,
      title: treeNodes.title,
      content: treeNodes.content,
      sortOrder: treeNodes.sortOrder,
      storyTimeOrder: treeNodes.storyTimeOrder,
      version: treeNodes.version,
      updatedAt: treeNodes.updatedAt,
      sourceUri: treeNodes.sourceUri,
    })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, projectId),
        eq(treeNodes.nodeType, "scene"),
        isNull(treeNodes.archivedAt),
        inArray(treeNodes.id, [...orderedSceneIds]),
      ),
    );
  const rowsById = new Map<
    string,
    Omit<ProjectNarrativeSourceRow, "orderIndex">
  >();
  for (const row of rows) rowsById.set(row.nodeId, row);

  const orderedRows: ProjectNarrativeSourceRow[] = [];
  orderedSceneIds.forEach((nodeId, orderIndex) => {
    const row = rowsById.get(nodeId);
    if (row) orderedRows.push({ ...row, orderIndex });
  });
  return orderedRows;
}

type NodeAiSettings = Pick<TreeNode, "id" | "nodeType" | "contextMode">;
export function getNode(
  id: string,
  projection: "ai",
): Promise<NodeAiSettings | undefined>;
export function getNode(id: string): Promise<TreeNode | undefined>;
export async function getNode(
  id: string,
  projection?: "ai",
): Promise<NodeAiSettings | undefined> {
  const query =
    projection === "ai"
      ? db.select({
          id: treeNodes.id,
          nodeType: treeNodes.nodeType,
          contextMode: treeNodes.contextMode,
        })
      : db.select();
  const rows = await query.from(treeNodes).where(eq(treeNodes.id, id));
  return rows[0];
}

/**
 * DR-UND-1: the columns of a deleted node that `tree_node_create` does not
 * write, passed only by the Undo of a delete (Main and Native refuse it for any
 * other origin). Same keys as `TREE_NODE_RESTORE_STATE_KEYS` in
 * `electron/shared/ipcContract.ts`. The seven `chronicle*` keys are one group
 * (the Scene's date range): sent together, and only when the row's range is not
 * the INSERT's default.
 */
export interface TreeNodeRestoreState {
  intent?: string;
  storyTimeOrder?: string;
  storyTimeLabel?: string;
  povCharacterId?: string;
  locationId?: string;
  contextMode?: string;
  aliases?: string;
  excludedAliases?: string;
  unplacedBeatsDoc?: string;
  unplacedBeatPreview?: string;
  placedBeatPreview?: string;
  createdAt?: string;
  chronicleStartTime?: number;
  chronicleStartMinute?: number;
  chronicleStartGranularity?: string;
  chronicleEndTime?: number;
  chronicleEndMinute?: number;
  chronicleEndGranularity?: string;
  chroniclePrecision?: string;
}

const RESTORE_GRANULARITIES: readonly string[] = [
  "none",
  "season",
  "year",
  "month",
  "day",
  "time",
];
const RESTORE_PRECISIONS: readonly string[] = ["exact", "approx", "unknown"];

/**
 * The same shape check Main and Native apply to the `chronicle*` group of a
 * `restoreState` (safe integers, known words; the range's consistency is not
 * checked there, so a reversed or incomplete legacy range is sent as it is).
 * A row that fails it would make the whole Undo throw, so it is not sent.
 */
function chronicleGroupIsRestorable(row: {
  chronicleStartTime: number | null;
  chronicleStartMinute: number | null;
  chronicleStartGranularity: string;
  chronicleEndTime: number | null;
  chronicleEndMinute: number | null;
  chronicleEndGranularity: string;
  chroniclePrecision: string;
}): boolean {
  const integerOrNull = (value: unknown): boolean =>
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value));
  return (
    integerOrNull(row.chronicleStartTime) &&
    integerOrNull(row.chronicleStartMinute) &&
    integerOrNull(row.chronicleEndTime) &&
    integerOrNull(row.chronicleEndMinute) &&
    RESTORE_GRANULARITIES.includes(row.chronicleStartGranularity) &&
    RESTORE_GRANULARITIES.includes(row.chronicleEndGranularity) &&
    RESTORE_PRECISIONS.includes(row.chroniclePrecision)
  );
}

/** A node's row as it was in the database just before a delete. */
export interface TreeNodeRestoreSnapshot {
  content: string;
  sourceUri: string | null;
  sourceMtime: string | null;
  restoreState: TreeNodeRestoreState;
  chronicleUnreadable?: true;
  /** 読んだ時の題・あらすじ・状態。Undo はこれで項目を作り直す（古い店の値は使わない）。 */
  title?: string;
  synopsis?: string | null;
  status?: string | null;
}

/** 取り消しの控えに使う列。schema の mock に備え、呼び出し時に組み立てる。 */
const restoreRowColumns = () => ({
  content: treeNodes.content,
  sourceUri: treeNodes.sourceUri,
  sourceMtime: treeNodes.sourceMtime,
  intent: treeNodes.intent,
  storyTimeOrder: treeNodes.storyTimeOrder,
  storyTimeLabel: treeNodes.storyTimeLabel,
  povCharacterId: treeNodes.povCharacterId,
  locationId: treeNodes.locationId,
  contextMode: treeNodes.contextMode,
  aliases: treeNodes.aliases,
  excludedAliases: treeNodes.excludedAliases,
  unplacedBeatsDoc: treeNodes.unplacedBeatsDoc,
  unplacedBeatPreview: treeNodes.unplacedBeatPreview,
  placedBeatPreview: treeNodes.placedBeatPreview,
  createdAt: treeNodes.createdAt,
  chronicleStartTime: treeNodes.chronicleStartTime,
  chronicleStartMinute: treeNodes.chronicleStartMinute,
  chronicleStartGranularity: treeNodes.chronicleStartGranularity,
  chronicleEndTime: treeNodes.chronicleEndTime,
  chronicleEndMinute: treeNodes.chronicleEndMinute,
  chronicleEndGranularity: treeNodes.chronicleEndGranularity,
  chroniclePrecision: treeNodes.chroniclePrecision,
  title: treeNodes.title,
  synopsis: treeNodes.synopsis,
  status: treeNodes.status,
});

/** The columns a restore reads, as the schema types them. */
type RestoreRow = Pick<
  typeof treeNodes.$inferSelect,
  keyof ReturnType<typeof restoreRowColumns>
>;

/**
 * Read the row an Undo of a delete must put back, from the database (not from
 * the Tree store: a note's `content` there is the value loaded at open time,
 * and the store lags writes made outside it). Waits for a pending scene body
 * write first, like `loadSceneContent`. `null` when the row is gone.
 */
export async function loadTreeNodeRestoreSnapshot(
  nodeId: string,
): Promise<TreeNodeRestoreSnapshot | null> {
  await awaitPendingSceneContentWrite(nodeId);
  const rows = await db
    .select(restoreRowColumns())
    .from(treeNodes)
    .where(eq(treeNodes.id, nodeId));
  const row = rows[0];
  return row ? restoreSnapshotOfRow(row, nodeId) : null;
}

/** The snapshot an Undo takes from one row (see `loadTreeNodeRestoreSnapshot`). */
function restoreSnapshotOfRow(
  row: RestoreRow,
  nodeId: string,
): TreeNodeRestoreSnapshot {
  const restoreState: TreeNodeRestoreState = {};
  // ゴミ箱には読み値をそのまま渡し、取り消しの送信時に配列か確かめる。
  restoreState.unplacedBeatsDoc = row.unplacedBeatsDoc;
  for (const key of [
    "intent",
    "storyTimeOrder",
    "storyTimeLabel",
    "povCharacterId",
    "locationId",
    "contextMode",
    "aliases",
    "excludedAliases",
    "unplacedBeatPreview",
    "placedBeatPreview",
    "createdAt",
  ] as const) {
    const value = row[key];
    if (typeof value === "string") restoreState[key] = value;
  }
  // The date range goes as one group, and only when it differs from what the
  // create's INSERT leaves (NULL day and minute, `none`, `none`, `exact`).
  const chronicleIsDefault =
    row.chronicleStartTime === null &&
    row.chronicleStartMinute === null &&
    row.chronicleStartGranularity === "none" &&
    row.chronicleEndTime === null &&
    row.chronicleEndMinute === null &&
    row.chronicleEndGranularity === "none" &&
    row.chroniclePrecision === "exact";
  const chronicleUnreadable =
    !chronicleIsDefault && !chronicleGroupIsRestorable(row);
  if (chronicleUnreadable) {
    // A legacy row whose date range cannot be sent in the shape Main and Native
    // accept (a REAL day or minute, a granularity outside the known words).
    // The Undo must still succeed: the date alone is left out (it comes back
    // unset, as an Undo always did), and the reason is logged.
    debugLog.warn(
      "tree",
      "undo date range not restorable",
      `${nodeId}: the stored date range has a value of an unexpected shape`,
    );
  } else if (!chronicleIsDefault) {
    restoreState.chronicleStartGranularity = row.chronicleStartGranularity;
    restoreState.chronicleEndGranularity = row.chronicleEndGranularity;
    restoreState.chroniclePrecision = row.chroniclePrecision;
    for (const key of [
      "chronicleStartTime",
      "chronicleStartMinute",
      "chronicleEndTime",
      "chronicleEndMinute",
    ] as const) {
      const value = row[key];
      if (typeof value === "number") restoreState[key] = value;
    }
  }
  return {
    content: row.content,
    sourceUri: row.sourceUri ?? null,
    sourceMtime: row.sourceMtime ?? null,
    title: row.title,
    synopsis: row.synopsis ?? null,
    status: row.status ?? null,
    restoreState,
    ...(chronicleUnreadable ? { chronicleUnreadable: true } : {}),
  };
}

/** The text columns a restore reads; each is a string, null, or left out. */
const RESTORE_TEXT_KEYS = [
  "sourceUri",
  "sourceMtime",
  "synopsis",
  "status",
  "intent",
  "storyTimeOrder",
  "storyTimeLabel",
  "povCharacterId",
  "locationId",
  "contextMode",
  "aliases",
  "excludedAliases",
  "unplacedBeatsDoc",
  "unplacedBeatPreview",
  "placedBeatPreview",
  "createdAt",
] as const;

/** A row a delete transaction returned, or null when it lacks what a restore reads. */
function restoreRowFromWire(
  value: unknown,
): (RestoreRow & { id: string }) | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    typeof row.title !== "string" ||
    typeof row.content !== "string"
  ) {
    return null;
  }
  for (const key of RESTORE_TEXT_KEYS) {
    const field = row[key];
    if (field !== undefined && field !== null && typeof field !== "string") {
      return null;
    }
  }
  return value as RestoreRow & { id: string };
}

/**
 * Takes the rows that a delete read inside its own transaction out of its
 * receipt, keyed by node id. They are the values the database held at the
 * delete, so an Undo and the Trash use them rather than a read made before it.
 * The receipt kept for the history does not hold them afterwards.
 */
export function takeDeletedRowSnapshots(
  receipt: { restoreRows?: unknown[] } | undefined,
): Map<string, TreeNodeRestoreSnapshot> {
  const snapshots = new Map<string, TreeNodeRestoreSnapshot>();
  if (!receipt) return snapshots;
  for (const value of receipt.restoreRows ?? []) {
    const row = restoreRowFromWire(value);
    if (row) snapshots.set(row.id, restoreSnapshotOfRow(row, row.id));
    else
      debugLog.warn(
        "tree",
        "delete row not restorable",
        "a row the delete returned does not have the restore shape",
      );
  }
  delete receipt.restoreRows;
  return snapshots;
}

/**
 * まとめての削除の前に、取り消しの控えに使う列を全部の行で読めるかだけを確かめる。
 * 読めない行が 1 つでもあれば throw する。どの行かは呼ぶ側が 1 件ずつ調べる。
 */
export async function checkTreeNodeRestoreRows(
  nodeIds: readonly string[],
): Promise<void> {
  await Promise.all(nodeIds.map((id) => awaitPendingSceneContentWrite(id)));
  const CHUNK = 500;
  for (let i = 0; i < nodeIds.length; i += CHUNK) {
    await db
      .select(restoreRowColumns())
      .from(treeNodes)
      .where(inArray(treeNodes.id, nodeIds.slice(i, i + CHUNK)));
  }
}

/**
 * The id of another row of the Project that already points at `sourceUri`
 * (the external-file link), or `null`. `source_uri` has no unique constraint,
 * and the mount reconcile makes a new node for a file that has none, so an Undo
 * that restored the link while a reconcile had made a node for the same file
 * would leave two Scenes on one file.
 */
export async function findNodeIdBySourceUri(
  projectId: string,
  sourceUri: string,
  exceptId: string,
): Promise<string | null> {
  const rows = await db
    .select({ id: treeNodes.id })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, projectId),
        eq(treeNodes.sourceUri, sourceUri),
      ),
    );
  return rows.find((row) => row.id !== exceptId)?.id ?? null;
}

export async function createNode(
  data: Pick<
    NewTreeNode,
    "id" | "projectId" | "nodeType" | "title" | "sortOrder"
  > &
    Partial<
      Pick<
        NewTreeNode,
        | "parentId"
        | "status"
        | "synopsis"
        | "sourceUri"
        | "sourceMtime"
        | "content"
      >
    > & {
      /** AI への渡し方。メモの作成だけが渡せる。 */
      contextMode?: "hidden" | "suppress" | "mentioned" | "always";
    },
  options: {
    writeContext?: CanonicalWriteContext;
    /** Scene storage identity used by external-file replacement fences. */
    timelapseDocumentIdentity?: TimelapseDocumentIdentity;
    /** Only the Undo of a delete passes this (DR-UND-1). */
    restoreState?: TreeNodeRestoreState;
    linkReceiptId?: string;
    /** Only the scan import passes this (see `runScanStagingMutation`). */
    scanStagingImport?: boolean;
  } = {},
): Promise<TreeNodeWriteResult> {
  const writeContext = options.writeContext ?? createCanonicalWriteContext();
  const write = async (): Promise<TreeNodeWriteResult> => {
    const result = await invoke<TreeNodeWriteResult>("tree_node_create", {
      payload: Object.fromEntries(
        Object.entries({
          ...data,
          ...writeContext,
          canonicalPayload: {
            parentId: data.parentId ?? null,
            sortOrder: data.sortOrder,
            title: data.title,
          },
          restoreState: options.restoreState,
          linkReceiptId: options.linkReceiptId,
          requireScanStaging: options.scanStagingImport || undefined,
        }).filter(([, value]) => value !== undefined),
      ),
    });
    commitHistoryWriteContext(writeContext);
    return hideTreeWriteReceipt(result);
  };
  // A staging project has no open editor or history to fence.
  if (options.scanStagingImport) {
    return runScanStagingMutation(data.projectId, write);
  }
  if (!Object.prototype.hasOwnProperty.call(data, "content")) {
    return runOrdinaryTimelapseMutation(data.projectId, write);
  }
  const documentIdentity: TimelapseDocumentIdentity | undefined =
    options.timelapseDocumentIdentity ??
    (data.nodeType === "scene"
      ? {
          projectId: data.projectId,
          domain: "editor",
          entityType: "scene",
          entityId: data.id,
          storage: "database",
        }
      : undefined);
  return runOrdinaryTimelapseBodyReplacement(
    {
      projectId: data.projectId,
      ...(documentIdentity ? { documentIdentity } : {}),
    },
    {
      commit: write,
      project: async (committed) => committed,
    },
  );
}

async function patchTreeNodeNative(
  id: string,
  projectId: string,
  patch: Record<string, unknown>,
  options: {
    baseVersion?: number;
    bumpVersion: boolean;
    updatedAt?: string;
    writeContext?: LegacyTreeRestoreWriteContext | CanonicalWriteContext;
    expectedFields?: TreeNodeExpectedFields | SceneBeatsTarget;
    timelapseDocStepCoverage?: TimelapseCoverageProof;
  },
): Promise<TreeNodeWriteResult> {
  const auditBefore = await getNode(id);
  const legacyRestoreContext =
    options.writeContext &&
    isLegacyTreeRestoreWriteContext(options.writeContext)
      ? options.writeContext
      : undefined;
  let canonicalContext: CanonicalWriteContext;
  if (legacyRestoreContext) {
    const authorityContext = createCanonicalWriteContext(
      "restore",
      undefined,
      legacyRestoreContext.requestId,
      { caller: "restore-controller" },
    );
    canonicalContext = {
      ...authorityContext,
      requestId: legacyRestoreContext.requestId,
      sessionId: legacyRestoreContext.sessionId,
      eventUid: legacyRestoreContext.eventUid,
      origin: legacyRestoreContext.origin,
      originalTransactionId: null,
      undoJournalId: null,
    };
  } else if (options.writeContext) {
    canonicalContext = options.writeContext as CanonicalWriteContext;
  } else {
    canonicalContext = createCanonicalWriteContext();
  }
  const payload = {
    ...canonicalContext,
    projectId,
    nodeId: id,
    canonicalPayload: {
      fields: Object.keys(patch).sort(),
      before: Object.fromEntries(
        Object.keys(patch).map((key) => [
          key,
          (auditBefore as unknown as Record<string, unknown> | undefined)?.[
            key
          ] ?? null,
        ]),
      ),
      after: patch,
    },
    patch: Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ),
    ...(options.expectedFields === undefined
      ? {}
      : { expectedFields: options.expectedFields }),
    bumpVersion: options.bumpVersion,
    updatedAt: options.updatedAt ?? nextTreeNodeMutationTimestamp(),
    ...(options.baseVersion === undefined
      ? {}
      : { baseVersion: options.baseVersion }),
    ...(options.timelapseDocStepCoverage
      ? { timelapseDocStepCoverage: options.timelapseDocStepCoverage }
      : {}),
    ...(legacyRestoreContext
      ? {
          origin: legacyRestoreContext.origin,
          sourceDomain: legacyRestoreContext.sourceDomain,
          opType: legacyRestoreContext.opType,
          changeEvent: {
            eventUid: legacyRestoreContext.eventUid,
            sessionId: legacyRestoreContext.sessionId,
            timestamp: legacyRestoreContext.timestamp,
          },
        }
      : {}),
  };
  const result = await invoke<TreeNodeWriteResult>("tree_node_patch", {
    payload,
  });
  commitHistoryWriteContext(canonicalContext);
  return hideTreeWriteReceipt(result);
}

export function updateNode(
  id: string,
  data: Partial<
    Pick<
      NewTreeNode,
      | "title"
      | "sortOrder"
      | "parentId"
      | "status"
      | "synopsis"
      | "intent"
      | "storyTimeOrder"
      | "storyTimeLabel"
      | "povCharacterId"
      | "locationId"
      | "chronicleStartTime"
      | "chronicleStartMinute"
      | "chronicleStartGranularity"
      | "chronicleEndTime"
      | "chronicleEndMinute"
      | "chronicleEndGranularity"
      | "chroniclePrecision"
      | "sourceUri"
      | "sourceMtime"
      | "archivedAt"
      | "content"
      | "contextMode"
      | "aliases"
      | "excludedAliases"
    >
  >,
  options: TreeNodeUpdateOptions = {},
): Promise<TreeNodeWriteResult | undefined> {
  const workspaceIdentity = getCurrentWorkspaceIdentity();
  // Metadata, Chronicle, preview, and content all share one tree_nodes row.
  // Keep generic metadata writes on the same per-scene issue-order chain as
  // content writes so their returned updatedAt token cannot arrive out of
  // order and poison a later Chronicle bulk OCC request.
  const write = () =>
    serializeSceneWrite(id, async () => {
      const current = await getNode(id);
      if (!current) return undefined;
      const temporalKeys = new Set([
        "storyTimeOrder",
        "storyTimeLabel",
        "chronicleStartTime",
        "chronicleStartMinute",
        "chronicleStartGranularity",
        "chronicleEndTime",
        "chronicleEndMinute",
        "chronicleEndGranularity",
        "chroniclePrecision",
      ]);
      if (Object.keys(data).some((key) => temporalKeys.has(key))) {
        const value = <K extends keyof typeof data, T>(
          key: K,
          fallback: T,
        ): T => (data[key] === undefined ? fallback : (data[key] as T));
        const expectedSceneDate = options.expectedSceneDate;
        if (expectedSceneDate) {
          assertSceneDateUnchanged(current, expectedSceneDate);
        }
        const temporalResult = await updateTemporalScene(
          current.projectId,
          id,
          {
            storyTimeOrder: value(
              "storyTimeOrder",
              current.storyTimeOrder ?? null,
            ),
            storyTimeLabel: value(
              "storyTimeLabel",
              current.storyTimeLabel ?? null,
            ),
            chronicleStartTime: value(
              "chronicleStartTime",
              current.chronicleStartTime ?? null,
            ),
            chronicleStartMinute: value(
              "chronicleStartMinute",
              current.chronicleStartMinute ?? null,
            ),
            chronicleStartGranularity: value(
              "chronicleStartGranularity",
              current.chronicleStartGranularity ?? "none",
            ),
            chronicleEndTime: value(
              "chronicleEndTime",
              current.chronicleEndTime ?? null,
            ),
            chronicleEndMinute: value(
              "chronicleEndMinute",
              current.chronicleEndMinute ?? null,
            ),
            chronicleEndGranularity: value(
              "chronicleEndGranularity",
              current.chronicleEndGranularity ?? "none",
            ),
            chroniclePrecision: value(
              "chroniclePrecision",
              current.chroniclePrecision ?? "exact",
            ),
            baseVersion: current.version,
          },
          { writeContext: options.writeContext },
        ).catch((error: unknown) => {
          const message = rootCause(error);
          // 照合の後に別の書き込みが入った時と、戻す欄だけでは別の所で変わった欄と
          // 組にならない時。どちらも、操作の後の変更が原因。
          if (
            expectedSceneDate &&
            (message.includes("NEX_TEMPORAL_SCENE_VERSION_MISMATCH") ||
              message.includes("NEX_TEMPORAL_CHRONICLE_INVALID"))
          ) {
            throw sceneDateHistoryConflict(id, message);
          }
          throw error;
        });
        // この書込みは本文もビートも変えず、版だけを進める。開いている画面へ引き継がないと、
        // 後の Grid のビートの引き継ぎが届かず、本文の保存が拒まれ続ける。
        // 版とビートの列は、照合した版と同じ 1 回の読み（current）の値。
        handOffSceneVersion(id, {
          from: current.version,
          to: temporalResult.version,
          unplacedBeatsDoc: current.unplacedBeatsDoc,
        });
        const persisted = hideTreeWriteReceipt({
          ...current,
          ...data,
          version: temporalResult.version,
          updatedAt: temporalResult.updatedAt,
          __writeReceipt: {
            changeEventUid: temporalResult.changeEventUid,
            maintenanceTransactionId: temporalResult.maintenanceTransactionId,
            undoJournalId: temporalResult.undoJournalId,
          },
        });
        publishPersistedTreeNodeMutation(persisted, workspaceIdentity);
        return persisted;
      }
      const persisted = await patchTreeNodeNative(id, current.projectId, data, {
        bumpVersion: false,
        writeContext: options.writeContext,
        expectedFields: options.expectedFields,
      }).catch((error: unknown) => {
        // 欄の照合の不一致は本文の衝突ではないので、帯と読み直しを出さない。
        if (options.expectedFields && error instanceof Error) {
          Object.assign(error, { historyConflictSurfaceSkipped: true });
        }
        throw error;
      });
      publishPersistedTreeNodeMutation(persisted, workspaceIdentity);
      return persisted;
    });
  const projectId = getCurrentProjectId();
  if (data.content === undefined) {
    return runOrdinaryTimelapseMutation(projectId, write, {
      ...(options.preexistingDraft ? { preexistingDraft: true } : {}),
      didCommit: (committed) => committed !== undefined,
    });
  }
  const documentIdentity: TimelapseDocumentIdentity = {
    projectId,
    domain: "editor",
    entityType: "scene",
    entityId: id,
    storage: "database",
  };
  return runOrdinaryTimelapseBodyReplacement(
    {
      projectId,
      documentIdentity,
      ...(options.preexistingDraft === true ? { preexistingDraft: true } : {}),
    },
    {
      commit: write,
      didCommit: (committed) => committed !== undefined,
      project: async (committed) => committed,
    },
  );
}

type TreeDeleteReceipt = CanonicalWriteReceipt & {
  sceneLinkSnapshots?: (LinkSnapshot & { sceneId: string })[];
  deletedIds?: string[];
  /** The rows the delete read in its transaction (not stored with a replayed response). */
  restoreRows?: unknown[];
};

export async function deleteNode(
  id: string,
  projectId?: string,
  options: {
    writeContext?: CanonicalWriteContext;
    collectLinks?: boolean;
  } = {},
): Promise<TreeDeleteReceipt | undefined> {
  const workspace = getCurrentWorkspaceIdentity();
  const current = await getNode(id);
  const scopedProjectId = projectId ?? current?.projectId;
  if (!scopedProjectId) return;
  return runOrdinaryTimelapseMutation(scopedProjectId, async () => {
    const writeContext = options.writeContext ?? createCanonicalWriteContext();
    const result = await invoke<TreeDeleteReceipt>("tree_node_delete", {
      payload: {
        ...(options.collectLinks ? { collectLinks: true } : {}),
        projectId: scopedProjectId,
        nodeId: id,
        ...writeContext,
        canonicalPayload: { id },
      },
    });
    commitHistoryWriteContext(writeContext);
    if (result?.deletedIds?.length) {
      finishBeatDrafts({
        workspace,
        projectId: scopedProjectId,
        deletedIds: result.deletedIds,
      });
    }
    return treeWriteReceipt(result);
  });
}

export interface TemporalScenePatch {
  storyTimeOrder: string | null;
  storyTimeLabel: string | null;
  chronicleStartTime: number | null;
  chronicleStartMinute: number | null;
  chronicleStartGranularity: string;
  chronicleEndTime: number | null;
  chronicleEndMinute: number | null;
  chronicleEndGranularity: string;
  chroniclePrecision: string;
  baseVersion: number;
}

export interface TemporalScenePatchResult {
  sceneId: string;
  version: number;
  updatedAt: string;
  changeEventUid: string;
  maintenanceTransactionId: string;
  undoJournalId: string;
}

export async function updateTemporalScene(
  projectId: string,
  sceneId: string,
  patch: TemporalScenePatch,
  options: { writeContext?: CanonicalWriteContext } = {},
): Promise<TemporalScenePatchResult> {
  const writeContext = options.writeContext ?? createCanonicalWriteContext();
  const result = await invoke<TemporalScenePatchResult>(
    "temporal_scene_patch",
    {
      payload: {
        ...writeContext,
        projectId,
        targetId: sceneId,
        baseVersion: patch.baseVersion,
        storyTimeOrder: patch.storyTimeOrder,
        storyTimeLabel: patch.storyTimeLabel,
        startTime: patch.chronicleStartTime,
        startMinute: patch.chronicleStartMinute,
        startGranularity: patch.chronicleStartGranularity,
        endTime: patch.chronicleEndTime,
        endMinute: patch.chronicleEndMinute,
        endGranularity: patch.chronicleEndGranularity,
        precision: patch.chroniclePrecision,
      },
    },
  );
  commitHistoryWriteContext(writeContext);
  return result;
}

// --- Scene content operations ---

export interface SaveScenePayload {
  content: string;
  /** Optional explicit Project authority for callers outside the loaded UI. */
  projectId?: string;
  /** Accepted doc.step capability for the body represented by `content`. */
  timelapseDocument?: TimelapseDocumentRef;
  /** Structural identity used when a replacement fence is required. */
  timelapseDocumentIdentity?: TimelapseDocumentIdentity;
  /** Proof materialized by the central body runner immediately before commit. */
  timelapseDocStepCoverage?: TimelapseCoverageProof;
  unplacedBeatsDoc?: string;
  charCount?: number;
  /** Loaded scene version for editor OCC. Omit for authoritative headless writers. */
  baseVersion?: number;
  /** Renderer-wide monotonic tree token shared with the native bundle. */
  updatedAt?: string;
  writeContext?: CanonicalWriteContext | LegacyTreeRestoreWriteContext;
}

export class SceneContentConflictError extends Error {
  constructor(sceneId: string) {
    super(`Scene content conflict or missing scene: ${sceneId}`);
    this.name = "SceneContentConflictError";
  }
}

export interface DerivedPreviews {
  /** Always recomputed from `payload.content`. */
  placedBeatPreview: string | null;
  /** Recomputed from `unplacedBeatsDoc` when that field is part of the payload. */
  unplacedBeatPreview?: string | null;
  unplacedBeatIds?: string[];
  /** Exact scene revision written with this content. */
  contentVersion: number;
  contentUpdatedAt: string;
}

/**
 * Save scene content to the DB.
 * Accepts either a plain JSON string (legacy callers) or a full payload object.
 *
 * Both preview caches (`placed_beat_preview` and `unplaced_beat_preview`) are
 * derived inside this function from `content` / `unplacedBeatsDoc`, so every
 * writer of `content` keeps the caches in sync without having to remember.
 *
 * The derived preview values are returned so callers can update in-memory
 * state (e.g. tree store) without recomputing.
 */
export async function saveSceneContent(
  sceneId: string,
  payloadOrContent: string | SaveScenePayload,
): Promise<DerivedPreviews> {
  const payload: SaveScenePayload =
    typeof payloadOrContent === "string"
      ? { content: payloadOrContent }
      : payloadOrContent;
  const projectId =
    payload.projectId ??
    payload.timelapseDocumentIdentity?.projectId ??
    getCurrentProjectId();
  const documentIdentity: TimelapseDocumentIdentity =
    payload.timelapseDocumentIdentity ?? {
      projectId,
      domain: "editor",
      entityType: "scene",
      entityId: sceneId,
      storage: "database",
    };
  const commit = (
    coverage: TimelapseCoverageProof | undefined,
  ): Promise<DerivedPreviews> =>
    serializeSceneWrite(sceneId, () =>
      saveSceneContentInner(
        sceneId,
        coverage ? { ...payload, timelapseDocStepCoverage: coverage } : payload,
      ),
    );

  if (payload.timelapseDocument) {
    return runTimelapseBodyWrite(
      {
        projectId,
        allowDegraded: true,
        coverageReceipt: payload.timelapseDocument,
        documentIdentity,
        content: payload.content,
      },
      {
        commit,
        didCommit: (committed) => committed.contentVersion !== 0,
        project: async (committed) => committed,
      },
    );
  }

  return runOrdinaryTimelapseBodyReplacement(
    { projectId, documentIdentity },
    {
      commit: () => commit(undefined),
      didCommit: (committed) => committed.contentVersion !== 0,
      project: async (committed) => committed,
    },
  );
}

/**
 * `saveSceneContent` のチェーン非経由の内部実装。
 *
 * serializeSceneWrite の**チェーン単位の内側**から呼ぶためのもの
 * (persistSceneBody は content 書き込みと authorship/foreshadow/annotation の
 * full-replace cascade を単一チェーン単位として実行する)。チェーン単位の中で
 * 公開 `saveSceneContent` を呼ぶと、同一チェーンへの自己 await でデッドロック
 * するため、この分離が必要。直接呼ぶのはチェーン単位内のみ — 通常の呼び出し
 * 側は必ず `saveSceneContent` を使うこと。
 */
export async function saveSceneContentInner(
  sceneId: string,
  payloadOrContent: string | SaveScenePayload,
): Promise<DerivedPreviews> {
  const workspaceIdentity = getCurrentWorkspaceIdentity();
  const payload: SaveScenePayload =
    typeof payloadOrContent === "string"
      ? { content: payloadOrContent }
      : payloadOrContent;

  const placedBeatPreview = derivePlacedPreview(payload.content);
  const { unplacedBeatPreview, unplacedBeatIds } =
    payload.unplacedBeatsDoc !== undefined
      ? deriveUnplacedPreview(payload.unplacedBeatsDoc)
      : {};

  // 本文消失系の調査用 catch-all: content を書く全 writer がここを通る。
  // 「いつ・どの scene に・何バイトの content が書かれたか」を残す。
  debugLog.debug(
    "SceneAPI",
    `write ${sceneId.slice(0, 8)}`,
    JSON.stringify({ contentLen: payload.content.length }),
  );

  const contentUpdatedAt = payload.updatedAt ?? nextTreeNodeMutationTimestamp();

  const write = (async () => {
    const current = await getNode(sceneId);
    if (!current) return [];
    const persisted = await patchTreeNodeNative(
      sceneId,
      current.projectId,
      {
        content: payload.content,
        ...(payload.unplacedBeatsDoc !== undefined && {
          unplacedBeatsDoc: payload.unplacedBeatsDoc,
          unplacedBeatPreview,
        }),
        ...(payload.charCount !== undefined && {
          charCount: payload.charCount,
        }),
        placedBeatPreview,
      },
      {
        baseVersion:
          payload.baseVersion ??
          (payload.writeContext ? current.version : undefined),
        bumpVersion: true,
        updatedAt: contentUpdatedAt,
        writeContext: payload.writeContext,
        timelapseDocStepCoverage: payload.timelapseDocStepCoverage,
      },
    );
    return [
      {
        id: persisted.id,
        projectId: persisted.projectId,
        contentVersion: persisted.version,
        contentUpdatedAt: persisted.updatedAt,
      },
    ];
  })();
  trackSceneContentWrite(sceneId, write);
  const rows = await write;
  const persisted = rows[0];
  if (!persisted && payload.baseVersion !== undefined) {
    throw new SceneContentConflictError(sceneId);
  }
  publishPersistedTreeNodeMutation(
    persisted
      ? {
          id: persisted.id,
          projectId: persisted.projectId,
          updatedAt: persisted.contentUpdatedAt,
        }
      : null,
    workspaceIdentity,
  );

  return {
    placedBeatPreview,
    unplacedBeatPreview,
    unplacedBeatIds,
    contentVersion: rows[0]?.contentVersion ?? 0,
    contentUpdatedAt: rows[0]?.contentUpdatedAt ?? contentUpdatedAt,
  };
}

/**
 * 現在の scene 行の OCC version を返す (不在なら 0)。
 * prose_staging.base_version (propose 時点の version) との突き合わせ =
 * headless 自動適用の stale 検知用 (agent-writes/autoApplyProse.ts)。
 */
export async function getSceneVersion(sceneId: string): Promise<number> {
  // load 系と同じ read-after-write バリア: 未着の content 書き込み (とその
  // version bump) を追い越して古い version を読まない。
  await awaitPendingSceneContentWrite(sceneId);
  const rows = await db
    .select({ version: treeNodes.version })
    .from(treeNodes)
    .where(eq(treeNodes.id, sceneId));
  return rows[0]?.version ?? 0;
}

/** Load ProseMirror JSON content for a scene from the DB. Returns empty string if not found. */
export async function loadSceneContent(sceneId: string): Promise<string> {
  // 未着の content 書き込み (unmount flush 等の fire-and-forget) を追い越して
  // 編集前の行を読まないよう、pending write を待ってから SELECT する。
  await awaitPendingSceneContentWrite(sceneId);
  const rows = await db
    .select({ content: treeNodes.content })
    .from(treeNodes)
    .where(eq(treeNodes.id, sceneId));
  return rows[0]?.content ?? "";
}

/**
 * Save unplaced beats doc + preview without touching `content`.
 *
 * This still mutates the same tree_nodes aggregate as a full scene save, so it
 * participates in the same OCC version stream. A Grid writer must provide the
 * project identity and version it observed when loading the aggregate; without
 * that predicate a stale Grid edit could be followed by a full-editor save and
 * silently restore the old unplaced-beats document.
 *
 * Does NOT touch `placed_beat_preview` — that cache is derived from `content`,
 * which this function never modifies.
 */
export async function saveSceneBeatsOnly(
  sceneId: string,
  payload: {
    unplacedBeatsDoc: string;
    projectId: string;
    baseVersion: number;
    /** 読取時の isFileBackedNode と場面の識別値。false でも生きた DB 場面を要求する。 */
    expectedTarget?: SceneBeatsTarget;
  },
): Promise<{
  unplacedBeatPreview: string | null;
  unplacedBeatIds?: string[];
  contentVersion: number;
  contentUpdatedAt: string;
}> {
  const { unplacedBeatPreview, unplacedBeatIds } = deriveUnplacedPreview(
    payload.unplacedBeatsDoc,
  );
  const workspaceIdentity = getCurrentWorkspaceIdentity();
  // 同一 tree_nodes 行を書くため saveSceneContent と同じ per-scene チェーンに載せる。
  const rows = await serializeSceneWrite(sceneId, async () => {
    const persisted = await patchTreeNodeNative(
      sceneId,
      payload.projectId,
      {
        unplacedBeatsDoc: payload.unplacedBeatsDoc,
        unplacedBeatPreview,
      },
      {
        baseVersion: payload.baseVersion,
        bumpVersion: true,
        expectedFields: payload.expectedTarget,
      },
    );
    return [
      {
        id: persisted.id,
        projectId: persisted.projectId,
        contentVersion: persisted.version,
        contentUpdatedAt: persisted.updatedAt,
      },
    ];
  });
  const persisted = rows[0];
  if (!persisted) {
    throw new SceneContentConflictError(sceneId);
  }
  publishPersistedTreeNodeMutation(
    {
      id: persisted.id,
      projectId: persisted.projectId,
      updatedAt: persisted.contentUpdatedAt,
    },
    workspaceIdentity,
  );
  return {
    unplacedBeatPreview,
    unplacedBeatIds,
    contentVersion: persisted.contentVersion,
    contentUpdatedAt: persisted.contentUpdatedAt,
  };
}

/**
 * Persist only the cached `placed_beat_preview` column. Used by the lazy
 * backfill path when a legacy scene is loaded that has placed sceneBeat
 * nodes but no cached preview yet. The cache lives on the same tree_nodes
 * aggregate as content, so the write uses the loaded project/version token
 * and advances that version exactly like other aggregate mutations.
 */
export async function savePlacedBeatPreviewOnly(
  sceneId: string,
  payload: {
    placedBeatPreview: string | null;
    projectId: string;
    baseVersion: number;
  },
): Promise<{
  contentVersion: number;
  contentUpdatedAt: string;
}> {
  const workspaceIdentity = getCurrentWorkspaceIdentity();
  // 同一 tree_nodes 行を書くため saveSceneContent と同じ per-scene チェーンに載せる。
  const rows = await serializeSceneWrite(sceneId, async () => {
    const persisted = await patchTreeNodeNative(
      sceneId,
      payload.projectId,
      { placedBeatPreview: payload.placedBeatPreview },
      {
        baseVersion: payload.baseVersion,
        bumpVersion: true,
      },
    );
    return [
      {
        id: persisted.id,
        projectId: persisted.projectId,
        contentVersion: persisted.version,
        contentUpdatedAt: persisted.updatedAt,
      },
    ];
  });
  const persisted = rows[0];
  if (!persisted) {
    throw new SceneContentConflictError(sceneId);
  }
  publishPersistedTreeNodeMutation(
    {
      id: persisted.id,
      projectId: persisted.projectId,
      updatedAt: persisted.contentUpdatedAt,
    },
    workspaceIdentity,
  );
  return {
    contentVersion: persisted.contentVersion,
    contentUpdatedAt: persisted.contentUpdatedAt,
  };
}

/** Load scene content + unplaced beats doc in one query. */
export async function loadSceneFull(sceneId: string): Promise<{
  content: string;
  unplacedBeatsDoc: string;
  projectId: string;
  version: number;
}> {
  // loadSceneContent と同じ read-after-write バリア (pendingSceneWrites 参照)。
  await awaitPendingSceneContentWrite(sceneId);
  const rows = await db
    .select({
      content: treeNodes.content,
      unplacedBeatsDoc: treeNodes.unplacedBeatsDoc,
      projectId: treeNodes.projectId,
      version: treeNodes.version,
    })
    .from(treeNodes)
    .where(eq(treeNodes.id, sceneId));
  return {
    content: rows[0]?.content ?? "",
    unplacedBeatsDoc: rows[0]?.unplacedBeatsDoc ?? "[]",
    projectId: rows[0]?.projectId ?? "",
    version: rows[0]?.version ?? 0,
  };
}

/**
 * 複数シーンの content のみを取得する content 専用バッチ版。
 * loadScenesFull と同型 (inArray 500 件 chunk + read-after-write バリア) だが
 * unplacedBeatsDoc は引かない。renameEngine / mountManager のように本文だけ
 * 必要な呼び出し元の IPC ペイロードを削減する (H4)。
 * 返却は id → content の Map。存在しない id は含まれない。
 */
export async function loadSceneContents(
  sceneIds: string[],
): Promise<Map<string, string>> {
  await Promise.all(sceneIds.map((id) => awaitPendingSceneContentWrite(id)));
  const out = new Map<string, string>();
  const CHUNK = 500;
  for (let i = 0; i < sceneIds.length; i += CHUNK) {
    const slice = sceneIds.slice(i, i + CHUNK);
    if (slice.length === 0) continue;
    const rows = await db
      .select({ id: treeNodes.id, content: treeNodes.content })
      .from(treeNodes)
      .where(inArray(treeNodes.id, slice));
    for (const r of rows) out.set(r.id, r.content ?? "");
  }
  return out;
}

/**
 * 複数シーンの content + unplacedBeatsDoc を 1 クエリで取得するバッチ版。
 * loadSceneFull を N 連発すると 1 件ごとに IPC 往復 + drizzle sqlite-proxy の
 * warmed microtask(~150ms/件)が積み上がり、Mutex<Connection> で直列化される。
 * inArray で 1 往復に畳む(SQLite 変数上限を避けるため内部で 500 件ずつ分割)。
 * 返却は id → {content, unplacedBeatsDoc} の Map。存在しない id は含まれない。
 */
export async function loadScenesFull(
  sceneIds: string[],
): Promise<Map<string, { content: string; unplacedBeatsDoc: string }>> {
  // 単発の loadSceneContent / loadSceneFull と同じ read-after-write バリア
  // (pendingSceneWrites 参照)。pending の無い id は即解決するので、バッチでも
  // 追加コストは実質ゼロ。
  await Promise.all(sceneIds.map((id) => awaitPendingSceneContentWrite(id)));
  const out = new Map<string, { content: string; unplacedBeatsDoc: string }>();
  const CHUNK = 500;
  for (let i = 0; i < sceneIds.length; i += CHUNK) {
    const slice = sceneIds.slice(i, i + CHUNK);
    if (slice.length === 0) continue;
    const rows = await db
      .select({
        id: treeNodes.id,
        content: treeNodes.content,
        unplacedBeatsDoc: treeNodes.unplacedBeatsDoc,
      })
      .from(treeNodes)
      .where(inArray(treeNodes.id, slice));
    for (const r of rows) {
      out.set(r.id, {
        content: r.content ?? "",
        unplacedBeatsDoc: r.unplacedBeatsDoc ?? "[]",
      });
    }
  }
  return out;
}
