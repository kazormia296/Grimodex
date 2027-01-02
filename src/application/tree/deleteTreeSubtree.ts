import i18next from "@/lib/i18n";
import { toast } from "sonner";
import type { HistoryCommand } from "@/store/globalHistoryStore";
import type { TreeNodeData } from "@/features/tree/treeStore";
import type { TreeNodeRestoreSnapshot } from "@/features/tree/api";
import {
  SCENE_RESTORE_KEYS,
  type SceneRestoreFields,
} from "@/features/trash-bin/types";
import { debugLog, rootCause } from "@/lib/debugLog";
import { planRestoreSortOrders } from "./restoreSortOrders";

const REDO_CONTENT_CHANGED = "TREE_DELETE_REDO_CONTENT_CHANGED:";

// The later Redo steps were recorded with this subtree gone, so they leave the
// history together with the refused step.
function refuseRedoForChangedContent(
  nodeType: TreeNodeData["nodeType"],
  message: string,
  hasLaterRedoSteps: boolean,
): Error {
  const title = i18next.t(`tree.undo.${nodeType}RedoContentChanged`);
  if (hasLaterRedoSteps) {
    toast.error(title, {
      description: i18next.t("tree.undo.laterRedoRemoved"),
    });
  } else {
    toast.error(title);
  }
  return Object.assign(new Error(message), {
    historyNoticeHandled: true,
    historyDropsLaterRedo: true,
  });
}

interface TrashCapture {
  projectId: string;
  node: TreeNodeData;
  content: string;
  beats: string;
  sceneFields?: SceneRestoreFields;
  unplacedBeatsUnreadable: boolean;
  folderHintName: string | null;
  tempId: string;
}

interface TreeNavigationAuthority {
  release(): void;
}

type TreeMovedFields = Pick<
  TreeNodeData,
  "id" | "parentId" | "sortOrder" | "updatedAt" | "version"
>;

/** What a persisted delete reports back. */
export interface PersistedDelete {
  deletedIds?: readonly string[];
  /** Each removed node's row as the delete's own transaction read it. */
  rows?: ReadonlyMap<string, TreeNodeRestoreSnapshot>;
}

export interface DeleteTreeSubtreePorts {
  /** 見つからない場面の一覧から、確認後に読み直した行。 */
  archivedScene?: TreeNodeData;
  guardPending(): boolean;
  tryAcquireNavigationAuthority(): TreeNavigationAuthority | null;
  getNodes(): readonly TreeNodeData[];
  getActiveSceneId(): string;
  loadSceneContent(id: string): Promise<string>;
  /**
   * Read the row as the database holds it, just before a delete (DR-UND-1), so
   * an Undo puts back every column and not only the ones `create` writes.
   * Optional: without it an Undo restores the create fields only.
   */
  loadRestoreSnapshot?(id: string): Promise<TreeNodeRestoreSnapshot | null>;
  deletePersisted(id: string): Promise<PersistedDelete | void>;
  loadMovedNodes?(ids: readonly string[]): Promise<readonly TreeMovedFields[]>;
  flushPendingAutoSaves(id: string): Promise<void>;
  hasPendingOrFailedAutoSave(id: string): boolean;
  /** 渡すと、開いている画面の入力だけで止める。閉じた画面の下書きは保存を試みて先へ進む。 */
  hasUnsavedOpenEditor?(id: string): boolean;
  /** A sticky added or rewritten since the one read before the last delete. */
  hasChangedStickies(id: string): Promise<boolean>;
  /**
   * Re-create one node. Returns the fields the database set on the re-created
   * row that the store must take over (OCC token, and references that no longer
   * resolved).
   */
  restorePersisted(
    node: TreeNodeData,
    content?: string,
    snapshot?: TreeNodeRestoreSnapshot,
    sortOrder?: string,
  ): Promise<TreeRestoredFields | void>;
  applyNodes(nodes: TreeNodeData[], activeSceneId: string): void;
  recomputeSceneOrder(nodes: readonly TreeNodeData[]): void;
  isReplaying(): boolean;
  pushHistory(command: HistoryCommand): void;
  /** Whether the Redo stack holds steps after this one. */
  hasLaterRedoSteps(command: HistoryCommand): boolean;
  closeTabs(id: string): void;
  afterRestore?(): Promise<void>;
  hasLinkSnapshot?(nodeId: string): boolean;
  captureTrash(input: TrashCapture): void;
  /**
   * Cancel a delayed Trash capture. Returns true when the capture was still
   * pending (so it is now gone and an Undo that stops half way can give it
   * back); false or nothing when it was no longer pending: already written to
   * the Trash, or being written (a write in flight completes even when it is
   * cancelled, so such a scene may be in the Trash twice, never in neither).
   */
  cancelTrash(tempId: string): boolean | void;
  makeTrashTempId(node: TreeNodeData): string;
  recordChange(input: {
    rootId: string;
    deletedIds: string[];
    partialFailure: boolean;
    previousActiveSceneId: string;
  }): void;
  notifyDeleteFailure(error: unknown): void;
  deletedLabel: string;
}

/** What the database decided when it re-created a node; the store mirrors it. */
export type TreeRestoredFields = Partial<
  Pick<
    TreeNodeData,
    | "version"
    | "sortOrder"
    | "updatedAt"
    | "povCharacterId"
    | "locationId"
    | "sourceUri"
    | "sourceMtime"
    | "archivedAt"
  >
>;

function descendants(
  nodes: readonly TreeNodeData[],
  rootId: string,
): Set<string> {
  const result = new Set<string>();
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (result.has(current)) continue;
    result.add(current);
    for (const child of nodes) {
      if (child.parentId === current) queue.push(child.id);
    }
  }
  return result;
}

/**
 * The nodes of `nodes` that the delete's Undo Journal recorded, parents first,
 * each one connected to the root through other recorded nodes. A node added
 * to the folder after the Undo is not in the record (a Redo does not rewrite
 * it), so the next Undo cannot re-create it, and neither can one whose parent
 * is such a node.
 */
function recordedSubtree(
  nodes: readonly TreeNodeData[],
  recordedIds: ReadonlySet<string>,
  rootId: string,
): TreeNodeData[] {
  const kept = new Set<string>();
  const result: TreeNodeData[] = [];
  for (const node of parentsFirst(nodes)) {
    if (!recordedIds.has(node.id)) continue;
    if (node.id !== rootId && !(node.parentId && kept.has(node.parentId))) {
      continue;
    }
    kept.add(node.id);
    result.push(node);
  }
  return result;
}

function parentsFirst(nodes: readonly TreeNodeData[]): TreeNodeData[] {
  const ids = new Set(nodes.map((node) => node.id));
  const result: TreeNodeData[] = [];
  const visited = new Set<string>();
  function visit(node: TreeNodeData): void {
    if (visited.has(node.id)) return;
    if (node.parentId && ids.has(node.parentId)) {
      const parent = nodes.find((candidate) => candidate.id === node.parentId);
      if (parent) visit(parent);
    }
    visited.add(node.id);
    result.push(node);
  }
  for (const node of nodes) visit(node);
  return result;
}

type PendingSavePorts = Pick<
  DeleteTreeSubtreePorts,
  | "flushPendingAutoSaves"
  | "hasPendingOrFailedAutoSave"
  | "hasUnsavedOpenEditor"
>;

/** 消す全部（章の中も含む）のうち、編集欄に保存待ちの入力が残る項目。 */
export function pendingTextIds(
  nodes: readonly TreeNodeData[],
  rootIds: readonly string[],
  ports: PendingSavePorts,
): string[] {
  const ids = new Set(rootIds.flatMap((id) => [...descendants(nodes, id)]));
  return [...ids].filter((id) => ports.hasPendingOrFailedAutoSave(id));
}

/** 編集欄に残る入力を順に書き終える。1 つでも書き終えられなければ、そこで false。 */
export async function savePendingText(
  ids: readonly string[],
  ports: PendingSavePorts,
): Promise<boolean> {
  for (const id of ids) {
    let failed = false;
    try {
      await ports.flushPendingAutoSaves(id);
    } catch (error) {
      failed = true;
      debugLog.warn(
        "tree",
        "pending text not saved",
        `${id}: ${rootCause(error)}`,
      );
    }
    const blocked = ports.hasUnsavedOpenEditor
      ? ports.hasUnsavedOpenEditor(id)
      : failed || ports.hasPendingOrFailedAutoSave(id);
    if (blocked) return false;
  }
  return true;
}

/**
 * まとめての削除の前に、取り消しで本文まで入れ直せるかを全部の対象で確かめる。
 * 行も本文も読めない項目が 1 つでもあれば、その失敗を返す。
 */
export async function findDeleteReadFailure(
  nodes: readonly TreeNodeData[],
  rootIds: readonly string[],
  reads: {
    checkRows(ids: readonly string[]): Promise<unknown>;
    loadRestoreSnapshot(id: string): Promise<unknown>;
    loadSceneContent(id: string): Promise<unknown>;
  },
): Promise<{ error: unknown } | null> {
  const ids = new Set(rootIds.flatMap((id) => [...descendants(nodes, id)]));
  const targets = nodes.filter(
    (node) =>
      ids.has(node.id) && !node.archivedAt && node.nodeType !== "folder",
  );
  try {
    await reads.checkRows(targets.map((node) => node.id));
    return null;
  } catch (error) {
    // どの項目かと、場面の本文だけは読めるかを、下で 1 件ずつ調べる。
    debugLog.warn("tree", "undo snapshots unreadable", rootCause(error));
  }
  for (const node of targets) {
    try {
      await reads.loadRestoreSnapshot(node.id);
    } catch (error) {
      debugLog.warn(
        "tree",
        "undo snapshot unreadable",
        `${node.id}: ${rootCause(error)}`,
      );
      if (node.nodeType !== "scene") return { error };
      try {
        await reads.loadSceneContent(node.id);
      } catch (contentError) {
        return { error: contentError };
      }
    }
  }
  return null;
}

/** 削除結果に残った項目は、直下へ移した後の配置と版だけを読み直す。 */
async function reflectDeletion(
  ports: DeleteTreeSubtreePorts,
  targets: ReadonlySet<string>,
  deleted: ReadonlySet<string>,
): Promise<void> {
  const moved = new Set<string>();
  const hiddenParent = [...deleted].some((id) => !targets.has(id));
  for (const node of ports.getNodes()) {
    if (deleted.has(node.id)) continue;
    if (node.parentId && deleted.has(node.parentId)) moved.add(node.id);
    // 既に画面でだけ直下に出していた行にも、新しい並び値を反映する。
    if (hiddenParent && !node.parentId && !node.sourceUri) moved.add(node.id);
  }
  const placements = new Map<string, TreeMovedFields>();
  let readFailed = false;
  if (moved.size && ports.loadMovedNodes) {
    try {
      for (const row of await ports.loadMovedNodes([...moved])) {
        placements.set(row.id, row);
      }
    } catch (error) {
      readFailed = true;
      debugLog.warn("tree", "moved nodes unreadable", rootCause(error));
    }
  }
  const remaining = ports.getNodes().flatMap((node) => {
    if (deleted.has(node.id)) return [];
    const placement = placements.get(node.id);
    if (placement) return { ...node, ...placement };
    if (node.parentId && deleted.has(node.parentId)) {
      // 直前に保管された場面は通常の一覧には出さない。
      return readFailed && !node.sourceUri ? { ...node, parentId: null } : [];
    }
    return node;
  });
  const active = ports.getActiveSceneId();
  const nextActive =
    targets.has(active) && !remaining.some((node) => node.id === active)
      ? (remaining.find((node) => node.nodeType === "scene")?.id ?? "")
      : active;
  ports.applyNodes(remaining, nextActive);
  ports.recomputeSceneOrder(remaining);
  for (const id of deleted) ports.closeTabs(id);
}

// 控えを読む間に同期で保管中の場面が削除対象に戻るのを防ぐ。
const deletingFolders = new Set<Promise<boolean>>();
let refreshingTrees = 0;

export async function withExternalTreeRefresh<T>(
  refresh: () => Promise<T>,
): Promise<T> {
  refreshingTrees++;
  try {
    if (deletingFolders.size) await Promise.allSettled(deletingFolders);
    return await refresh();
  } finally {
    refreshingTrees--;
  }
}

/**
 * Delete a subtree while preserving partial-failure, trash, and history
 * semantics. The command owns cross-feature ordering; stores only apply the
 * resulting tree snapshots through ports.
 */
export async function deleteTreeSubtree(
  id: string,
  ports: DeleteTreeSubtreePorts,
): Promise<boolean> {
  if (ports.guardPending()) return false;
  const folder = ports
    .getNodes()
    .some((node) => node.id === id && node.nodeType === "folder");
  if (folder && refreshingTrees) {
    toast.error(i18next.t("common.error"));
    return false;
  }
  const navigationAuthority = ports.tryAcquireNavigationAuthority();
  if (!navigationAuthority) return false;
  const deletion = deleteTreeSubtreeWithAuthority(id, ports);
  if (folder) deletingFolders.add(deletion);
  try {
    return await deletion;
  } finally {
    deletingFolders.delete(deletion);
    navigationAuthority.release();
  }
}

/**
 * The node as the Undo and the Trash create it: its title, synopsis, status and
 * intent are the values read at the delete, not the store's copy, which may be older.
 */
function withRowFields(
  node: TreeNodeData,
  snapshot: TreeNodeRestoreSnapshot | undefined,
): TreeNodeData {
  if (!snapshot || snapshot.title === undefined) return node;
  return {
    ...node,
    title: snapshot.title,
    synopsis: snapshot.synopsis ?? null,
    status: snapshot.status ?? null,
    intent: snapshot.restoreState.intent ?? null,
  };
}

/** 削除できたら true。永続化に失敗したら false（画面の状態は変えない）。 */
async function deleteTreeSubtreeWithAuthority(
  id: string,
  ports: DeleteTreeSubtreePorts,
): Promise<boolean> {
  const nodes = [...ports.getNodes()];
  const targetIds = descendants(nodes, id);
  const candidates = ports.archivedScene
    ? [ports.archivedScene]
    : nodes.filter((node) => targetIds.has(node.id) && !node.archivedAt);
  const previousActiveSceneId = ports.getActiveSceneId();
  const trackHistory = !ports.isReplaying();
  const contentSnapshots: Record<string, string> = {};
  const restoreSnapshots: Record<string, TreeNodeRestoreSnapshot> = {};
  const unreadableSnapshots = new Set<string>();

  // Read what an Undo must put back. A failed read keeps the older snapshot
  // (the redo path). On the first delete a scene falls back to its body and the
  // create fields; the failure is returned when the body of a scene or a note
  // cannot be read at all, because an Undo would put it back empty.
  async function captureSnapshots(
    targets: readonly TreeNodeData[],
    keepOnFailure: boolean,
  ): Promise<{ error: unknown } | null> {
    let bodyFailure: { error: unknown } | null = null;
    for (const node of targets) {
      let snapshot: TreeNodeRestoreSnapshot | null = null;
      if (ports.loadRestoreSnapshot) {
        try {
          snapshot = await ports.loadRestoreSnapshot(node.id);
        } catch (error) {
          snapshot = null;
          if (node.nodeType === "note") bodyFailure ??= { error };
          // A scene or a folder stays deletable, but say so: this Undo restores
          // the create fields only, so after a reload the node's other columns
          // are the defaults.
          debugLog.warn(
            "tree",
            "undo snapshot unreadable",
            `${node.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (snapshot) {
        restoreSnapshots[node.id] = snapshot;
        unreadableSnapshots.delete(node.id);
      } else if (ports.loadRestoreSnapshot) {
        unreadableSnapshots.add(node.id);
      }
      if (node.nodeType !== "scene") continue;
      if (snapshot) {
        contentSnapshots[node.id] = snapshot.content;
        continue;
      }
      if (keepOnFailure && node.id in contentSnapshots) continue;
      try {
        contentSnapshots[node.id] = await ports.loadSceneContent(node.id);
      } catch (error) {
        contentSnapshots[node.id] = "";
        bodyFailure ??= { error };
      }
    }
    return bodyFailure;
  }

  // The row that the delete read inside its own transaction replaces the read
  // above, so a save made between the two reads is kept by the Undo and the Trash.
  function adoptDeletedRows(
    rows: ReadonlyMap<string, TreeNodeRestoreSnapshot> | undefined,
    removed: ReadonlySet<string>,
  ): void {
    for (const [nodeId, snapshot] of rows ?? []) {
      if (!removed.has(nodeId)) continue;
      restoreSnapshots[nodeId] = snapshot;
      contentSnapshots[nodeId] = snapshot.content;
      unreadableSnapshots.delete(nodeId);
    }
  }
  const bodyFailure = trackHistory
    ? await captureSnapshots(candidates, false)
    : null;
  if (ports.archivedScene && !restoreSnapshots[id]) return false;
  if (bodyFailure) {
    ports.notifyDeleteFailure(bodyFailure.error);
    return false;
  }
  // 削除の直前の並び。Undo が並び値を付け直す時に、元の位置を決める。
  let orderBefore: readonly TreeNodeData[] = nodes;

  let persisted: PersistedDelete | void;
  try {
    persisted = await ports.deletePersisted(id);
  } catch (error) {
    ports.notifyDeleteFailure(error);
    return false;
  }
  const successfullyDeleted = persisted?.deletedIds
    ? new Set(persisted.deletedIds)
    : targetIds;
  if (trackHistory) adoptDeletedRows(persisted?.rows, successfullyDeleted);
  const deletedNodes = candidates
    .filter((node) => successfullyDeleted.has(node.id))
    .map((node) => withRowFields(node, restoreSnapshots[node.id]));
  await reflectDeletion(ports, targetIds, successfullyDeleted);
  if (successfullyDeleted.size === 0) return true;

  ports.recordChange({
    rootId: id,
    deletedIds: [...successfullyDeleted],
    partialFailure: false,
    previousActiveSceneId,
  });
  const trashTempIds = new Map<string, string>();
  const trashCaptures = new Map<string, Omit<TrashCapture, "tempId">>();
  function trashContent(nodeId: string) {
    const snapshot = restoreSnapshots[nodeId];
    const state = snapshot?.restoreState;
    const beats = state?.unplacedBeatsDoc;
    const unplacedBeatsUnreadable = beats == null;
    if (unplacedBeatsUnreadable) {
      debugLog.warn("tree", "unplaced beats unreadable", nodeId);
    }
    let sceneFields: SceneRestoreFields | undefined;
    if (unreadableSnapshots.has(nodeId)) {
      sceneFields = { chronicleUnreadable: true, aliasesUnreadable: true };
      if (state?.intent !== undefined) sceneFields.intent = state.intent;
    } else if (state) {
      sceneFields = Object.fromEntries(
        SCENE_RESTORE_KEYS.filter((key) => state[key] !== undefined).map(
          (key) => [key, state[key]],
        ),
      );
      if (snapshot.chronicleUnreadable) sceneFields.chronicleUnreadable = true;
    }
    return {
      content: contentSnapshots[nodeId] ?? "",
      beats: beats ?? "[]",
      sceneFields,
      unplacedBeatsUnreadable,
    };
  }
  const outOfTrash = new Set<string>();
  function enqueueCapture(capture: Omit<TrashCapture, "tempId">) {
    const tempId = ports.makeTrashTempId(capture.node);
    trashTempIds.set(capture.node.id, tempId);
    outOfTrash.delete(capture.node.id);
    ports.captureTrash({ ...capture, tempId });
  }
  if (trackHistory) {
    for (const node of deletedNodes) {
      if (node.nodeType !== "scene") continue;
      const capture = {
        projectId: node.projectId,
        node,
        ...trashContent(node.id),
        folderHintName:
          deletedNodes.find((candidate) => candidate.id === node.parentId)
            ?.title ??
          nodes.find((candidate) => candidate.id === node.parentId)?.title ??
          null,
      };
      trashCaptures.set(node.id, capture);
      enqueueCapture(capture);
    }
  }

  if (!trackHistory) return true;
  const restoredIds = new Set<string>();
  const restoredFields = new Map<string, TreeRestoredFields>();
  // The nodes an Undo puts back into the store. A Redo refreshes them, so an
  // edit made between the Undo and the Redo is not lost by the next Undo.
  let undoNodes: TreeNodeData[] = deletedNodes;
  // Put the restored nodes into the store. A complete Undo shows the active
  // Scene it started from; one that stopped half way shows only what came
  // back and leaves the active Scene alone unless that Scene is among them.
  // A retry after an unknown outcome sees nodes it already showed, so the
  // store's copy of a restored id is replaced and never duplicated.
  function reflectRestored(complete: boolean): void {
    const shown = undoNodes
      .filter((node) => restoredIds.has(node.id))
      .map((node) => {
        const fields = restoredFields.get(node.id);
        return fields ? { ...node, ...fields } : node;
      })
      .filter((node) => !node.archivedAt);
    if (shown.length === 0) return;
    const shownIds = new Set(shown.map((node) => node.id));
    const restored = [
      ...ports.getNodes().filter((node) => !shownIds.has(node.id)),
      ...shown,
    ];
    ports.applyNodes(
      restored,
      complete || shownIds.has(previousActiveSceneId)
        ? previousActiveSceneId
        : ports.getActiveSceneId(),
    );
    ports.recomputeSceneOrder(restored);
  }
  const entry: HistoryCommand = {
    kind: "scenes",
    label: ports.deletedLabel,
    entityId: id,
    affectedEntities: deletedNodes.map((node) => ({
      kind: "scenes",
      entityId: node.id,
    })),
    async undo() {
      const navigationAuthority = ports.tryAcquireNavigationAuthority();
      if (!navigationAuthority) return;
      try {
        // 受け取り ID は一つの記録にだけ結べるため、復元の確定まで元の保留を使う。
        function cancelCapture(nodeId: string) {
          const tempId = trashTempIds.get(nodeId);
          if (tempId && !outOfTrash.has(nodeId) && ports.cancelTrash(tempId)) {
            outOfTrash.add(nodeId);
          }
        }
        for (const nodeId of trashTempIds.keys()) {
          if (!ports.hasLinkSnapshot?.(nodeId)) cancelCapture(nodeId);
        }
        try {
          // 再試行でも、まだ戻していない項目を今の兄弟に合わせて計画する。
          const sortOrders = planRestoreSortOrders(
            orderBefore,
            undoNodes
              .filter((node) => !restoredIds.has(node.id))
              .map((node) => ({
                ...node,
                sourceUri:
                  restoreSnapshots[node.id]?.sourceUri ?? node.sourceUri,
              })),
            ports.getNodes(),
          );
          for (const node of parentsFirst(undoNodes)) {
            if (restoredIds.has(node.id)) continue;
            const content =
              node.nodeType === "scene" ? contentSnapshots[node.id] : undefined;
            const snapshot = restoreSnapshots[node.id];
            const sortOrder = sortOrders.get(node.id);
            let fields: TreeRestoredFields | void;
            if (sortOrder !== undefined && sortOrder !== node.sortOrder) {
              fields = await ports.restorePersisted(
                node,
                content,
                snapshot,
                sortOrder,
              );
            } else {
              fields = snapshot
                ? await ports.restorePersisted(node, content, snapshot)
                : await ports.restorePersisted(node, content);
            }
            if (fields) restoredFields.set(node.id, fields);
            restoredIds.add(node.id);
            if (ports.hasLinkSnapshot?.(node.id)) cancelCapture(node.id);
          }
        } catch (error) {
          // The database holds the nodes restored so far: show them, and put
          // the scenes that did not come back into the Trash again.
          reflectRestored(false);
          for (const nodeId of [...outOfTrash]) {
            if (restoredIds.has(nodeId)) continue;
            const capture = trashCaptures.get(nodeId);
            if (capture) enqueueCapture(capture);
          }
          throw error;
        }
        reflectRestored(true);
      } finally {
        navigationAuthority.release();
        await ports.afterRestore?.();
      }
    },
    async redo() {
      const rootType =
        deletedNodes.find((node) => node.id === id)?.nodeType ?? "folder";
      // Text still in an editor would be neither in the row read below nor in
      // what the next Undo puts back, and a sticky written since the Undo would
      // live on in this history only. As in the Undo of a creation, the saves
      // finish before the navigation authority is taken.
      entry.retainOnVersionConflict = false;
      const refuseUnsaved = () => {
        // A save can succeed later, so the step stays for another Redo.
        entry.retainOnVersionConflict = true;
        toast.error(i18next.t("map.history.draftFlushFailed"));
        return Object.assign(
          new Error(`${REDO_CONTENT_CHANGED} version conflict: unsaved`),
          { historyNoticeHandled: true },
        );
      };
      for (const nodeId of descendants(ports.getNodes(), id)) {
        let saved = await savePendingText([nodeId], ports);
        let stickiesChanged = false;
        try {
          if (saved) stickiesChanged = await ports.hasChangedStickies(nodeId);
        } catch {
          saved = false;
        }
        if (!saved) throw refuseUnsaved();
        if (stickiesChanged) {
          throw refuseRedoForChangedContent(
            rootType,
            `${REDO_CONTENT_CHANGED} version conflict: sticky text`,
            ports.hasLaterRedoSteps(entry),
          );
        }
      }
      // 後の項目を待つ間に、先に書き終えた項目へ打たれた分。
      if (
        pendingTextIds(ports.getNodes(), [id], ports).some(
          ports.hasUnsavedOpenEditor ?? (() => true),
        )
      )
        throw refuseUnsaved();
      const navigationAuthority = ports.tryAcquireNavigationAuthority();
      if (!navigationAuthority) return;
      try {
        const current = [...ports.getNodes()];
        const currentIds = descendants(current, id);
        const refreshed = recordedSubtree(
          current.filter((node) => currentIds.has(node.id)),
          successfullyDeleted,
          id,
        );
        await captureSnapshots(refreshed, true);
        let redone: PersistedDelete | void;
        try {
          redone = await ports.deletePersisted(id);
          orderBefore = current;
        } catch (error) {
          const message = rootCause(error);
          if (message.includes(REDO_CONTENT_CHANGED)) {
            throw refuseRedoForChangedContent(
              rootType,
              message,
              ports.hasLaterRedoSteps(entry),
            );
          }
          throw error;
        }
        // やり直しの削除が確定したら、今回の受け取り ID で印付きの控えを積む。
        const removed = redone?.deletedIds
          ? new Set(redone.deletedIds)
          : currentIds;
        adoptDeletedRows(redone?.rows, removed);
        for (const node of refreshed) {
          if (!removed.has(node.id)) continue;
          const prior = trashCaptures.get(node.id);
          if (!prior) continue;
          const capture = {
            ...prior,
            node: withRowFields(node, restoreSnapshots[node.id]),
            ...trashContent(node.id),
          };
          trashCaptures.set(node.id, capture);
          if (unreadableSnapshots.has(node.id)) enqueueCapture(capture);
        }
        restoredIds.clear();
        restoredFields.clear();
        undoNodes = (refreshed.length ? refreshed : undoNodes)
          .filter((node) => removed.has(node.id))
          .map((node) => withRowFields(node, restoreSnapshots[node.id]));
        await reflectDeletion(ports, currentIds, removed);
      } finally {
        navigationAuthority.release();
      }
    },
  };
  ports.pushHistory(entry);
  return true;
}
