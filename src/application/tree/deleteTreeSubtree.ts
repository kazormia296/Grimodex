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

export interface DeleteTreeSubtreePorts {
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
  deletePersisted(id: string): Promise<void>;
  flushPendingAutoSaves(id: string): Promise<void>;
  hasPendingOrFailedAutoSave(id: string): boolean;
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
  const navigationAuthority = ports.tryAcquireNavigationAuthority();
  if (!navigationAuthority) return false;
  try {
    return await deleteTreeSubtreeWithAuthority(id, ports);
  } finally {
    navigationAuthority.release();
  }
}

/** 削除できたら true。永続化に失敗したら false（画面の状態は変えない）。 */
async function deleteTreeSubtreeWithAuthority(
  id: string,
  ports: DeleteTreeSubtreePorts,
): Promise<boolean> {
  const nodes = [...ports.getNodes()];
  const targetIds = descendants(nodes, id);
  const deletedNodes = nodes.filter((node) => targetIds.has(node.id));
  const previousActiveSceneId = ports.getActiveSceneId();
  const trackHistory = !ports.isReplaying();
  const contentSnapshots: Record<string, string> = {};
  const restoreSnapshots: Record<string, TreeNodeRestoreSnapshot> = {};
  const unreadableSnapshots = new Set<string>();

  // Read what an Undo must put back. A failed read keeps the older snapshot
  // (the redo path) or, on the first delete, falls back to the create fields.
  async function captureSnapshots(
    targets: readonly TreeNodeData[],
    keepOnFailure: boolean,
  ): Promise<void> {
    for (const node of targets) {
      let snapshot: TreeNodeRestoreSnapshot | null = null;
      if (ports.loadRestoreSnapshot) {
        try {
          snapshot = await ports.loadRestoreSnapshot(node.id);
        } catch (error) {
          snapshot = null;
          // Fail open on purpose (an Undo must stay possible), but say so: this
          // Undo restores the create fields only, so after a reload the node's
          // other columns (including a note's context mode) are the defaults.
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
      } catch {
        contentSnapshots[node.id] = "";
      }
    }
  }

  if (trackHistory) await captureSnapshots(deletedNodes, false);
  // 削除の直前の並び。Undo が並び値を付け直す時に、元の位置を決める。
  let orderBefore: readonly TreeNodeData[] = nodes;

  try {
    await ports.deletePersisted(id);
  } catch (error) {
    ports.notifyDeleteFailure(error);
    return false;
  }
  const successfullyDeleted = targetIds;

  const remaining = nodes.filter((node) => !successfullyDeleted.has(node.id));
  const nextActive = successfullyDeleted.has(previousActiveSceneId)
    ? (remaining.find((node) => node.nodeType === "scene")?.id ?? "")
    : previousActiveSceneId;
  ports.applyNodes(remaining, nextActive);
  ports.recomputeSceneOrder(remaining);
  if (successfullyDeleted.size === 0) return true;

  ports.recordChange({
    rootId: id,
    deletedIds: [...successfullyDeleted],
    partialFailure: false,
    previousActiveSceneId,
  });
  for (const deletedId of successfullyDeleted) ports.closeTabs(deletedId);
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
      if (!successfullyDeleted.has(node.id) || node.nodeType !== "scene")
        continue;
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
      });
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
      for (const nodeId of descendants(ports.getNodes(), id)) {
        let saved: boolean;
        let stickiesChanged = false;
        try {
          await ports.flushPendingAutoSaves(nodeId);
          saved = !ports.hasPendingOrFailedAutoSave(nodeId);
          if (saved) stickiesChanged = await ports.hasChangedStickies(nodeId);
        } catch {
          saved = false;
        }
        if (!saved) {
          // A save can succeed later, so the step stays for another Redo.
          entry.retainOnVersionConflict = true;
          toast.error(i18next.t("map.history.draftFlushFailed"));
          throw Object.assign(
            new Error(`${REDO_CONTENT_CHANGED} version conflict: unsaved`),
            { historyNoticeHandled: true },
          );
        }
        if (stickiesChanged) {
          throw refuseRedoForChangedContent(
            rootType,
            `${REDO_CONTENT_CHANGED} version conflict: sticky text`,
            ports.hasLaterRedoSteps(entry),
          );
        }
      }
      const navigationAuthority = ports.tryAcquireNavigationAuthority();
      if (!navigationAuthority) return;
      try {
        const current = [...ports.getNodes()];
        const currentIds = descendants(current, id);
        const refreshed = recordedSubtree(
          current.filter((node) => currentIds.has(node.id)),
          targetIds,
          id,
        );
        await captureSnapshots(refreshed, true);
        try {
          await ports.deletePersisted(id);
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
        for (const node of refreshed) {
          const prior = trashCaptures.get(node.id);
          if (!prior) continue;
          const capture = { ...prior, node, ...trashContent(node.id) };
          trashCaptures.set(node.id, capture);
          if (unreadableSnapshots.has(node.id)) enqueueCapture(capture);
        }
        restoredIds.clear();
        restoredFields.clear();
        if (refreshed.length > 0) undoNodes = refreshed;
        const next = current.filter((node) => !currentIds.has(node.id));
        const active = currentIds.has(ports.getActiveSceneId())
          ? (next.find((node) => node.nodeType === "scene")?.id ?? "")
          : ports.getActiveSceneId();
        ports.applyNodes(next, active);
        ports.recomputeSceneOrder(next);
        for (const deletedId of currentIds) ports.closeTabs(deletedId);
      } finally {
        navigationAuthority.release();
      }
    },
  };
  ports.pushHistory(entry);
  return true;
}
