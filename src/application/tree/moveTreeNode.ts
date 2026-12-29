import type { TreeNodeData } from "@/features/tree/treeStore";
import { cmpKeys, generateKeyBetween } from "@/features/tree/fractionalIndex";
import { planRestoreSortOrders } from "./restoreSortOrders";
import { isUnknownIpcOutcomeError } from "@/lib/ipcOutcome";
import { isVersionConflictError } from "@/lib/versionConflict";
import type { HistoryCommand } from "@/store/globalHistoryStore";
import {
  canScheduleQuiescenceMutation,
  isOnlyNarrativeSnapshotPending,
  waitForQuiescenceMutationAdmission,
} from "@/application/lifecycle/quiescenceLease";
import {
  capturePlacementScope,
  pendingPlacementRefresh,
  runTreePlacement,
  TreePlacementRefused,
} from "./treePlacement";

interface Placement {
  parentId: string | null;
  sortOrder: string;
}

export interface MoveTreeNodePorts {
  tryAcquireNavigationAuthority(): { release(): void } | null;
  getNodes(): readonly TreeNodeData[];
  applyNodes(nodes: TreeNodeData[]): void;
  persist(
    id: string,
    patch: Placement,
  ): Promise<{ sortOrder?: string; updatedAt?: string } | undefined>;
  recomputeSceneOrder(nodes: readonly TreeNodeData[]): void;
  isReplaying(): boolean;
  pushHistory(command: HistoryCommand): void;
  movedLabel: string;
}

function nextSortOrder(
  nodes: readonly TreeNodeData[],
  id: string,
  newParentId: string | null,
  afterId: string | null | undefined,
): string {
  const siblings = nodes
    .filter((node) => node.parentId === newParentId && node.id !== id)
    .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder));

  if (afterId === null) {
    return generateKeyBetween(null, siblings[0]?.sortOrder ?? null);
  }
  if (afterId === undefined) {
    return generateKeyBetween(siblings.at(-1)?.sortOrder ?? null, null);
  }

  const index = siblings.findIndex((node) => node.id === afterId);
  if (index === -1) throw new TreePlacementRefused();
  return generateKeyBetween(
    siblings[index]!.sortOrder,
    siblings[index + 1]?.sortOrder ?? null,
  );
}

async function waitForSnapshot(): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    const admitted = await waitForQuiescenceMutationAdmission(
      controller.signal,
      {
        narrativeOnly: true,
      },
    );
    if (!admitted) throw new TreePlacementRefused();
  } finally {
    clearTimeout(timer);
  }
}

async function moveOne(
  id: string,
  parentId: string | null,
  anchor: string | null | undefined,
  ports: MoveTreeNodePorts,
  current: () => boolean,
) {
  const nodes = ports.getNodes();
  const node = nodes.find((candidate) => candidate.id === id);
  if (!node || !current()) throw new TreePlacementRefused();
  const before = { parentId: node.parentId, sortOrder: node.sortOrder };
  const after = {
    parentId,
    sortOrder: nextSortOrder(nodes, id, parentId, anchor),
  };
  const saveIfPresent = async (placement: Placement) => {
    if (!current()) throw new TreePlacementRefused();
    const live = ports.getNodes();
    const target = placement.parentId;
    const validParent =
      target === null ||
      live.some(
        (n) =>
          n.id === target &&
          n.nodeType === "folder" &&
          n.projectId === node.projectId,
      );
    const present = live.some(
      (n) => n.id === id && n.projectId === node.projectId,
    );
    if (!present || !validParent) return false;
    const persisted = await ports.persist(id, placement);
    if (!current()) throw new TreePlacementRefused();
    if (!persisted) return false;
    // 道具の公開判定にも使うため、確定した順だけを反映する。
    const next = ports.getNodes().map((n) =>
      n.id === id
        ? {
            ...n,
            ...placement,
            // 保存側が希望と違う鍵で書いた時は、保存された値を使う。
            sortOrder: persisted.sortOrder ?? placement.sortOrder,
            updatedAt: persisted.updatedAt ?? n.updatedAt,
          }
        : n,
    );
    ports.applyNodes(next);
    ports.recomputeSceneOrder(next);
    return true;
  };
  const replay = async (placement: () => Placement) => {
    const lease = ports.tryAcquireNavigationAuthority();
    if (!lease) throw new TreePlacementRefused();
    try {
      const refresh = pendingPlacementRefresh();
      if (refresh) await refresh();
      if (await saveIfPresent(placement())) return;
    } catch (cause) {
      if (isVersionConflictError(cause) || isUnknownIpcOutcomeError(cause)) {
        throw cause;
      }
      throw new TreePlacementRefused("Tree move refused", { cause });
    } finally {
      lease.release();
    }
    // 配置の前提が失われた時は、本文の衝突を表示せず段の除外だけを知らせる。
    throw Object.assign(
      new Error("version conflict: tree move target missing"),
      {
        historyConflictSurfaceSkipped: true,
      },
    );
  };
  const restored = (): Placement => {
    const live = ports.getNodes();
    // ファイルと結び付いた項目は、ファイル名の並び値のまま戻す。
    const keepsFileKey =
      live.find((n) => n.id === id)?.sourceUri != null &&
      !/^[A-Za-z0-9]+$/.test(before.sortOrder);
    return {
      parentId: before.parentId,
      sortOrder: keepsFileKey
        ? before.sortOrder
        : (planRestoreSortOrders(
            nodes,
            [node],
            live.filter((n) => n.id !== id),
          ).get(id) ?? before.sortOrder),
    };
  };
  if (!(await saveIfPresent(after))) throw new TreePlacementRefused();
  ports.pushHistory({
    kind: "scenes",
    treeMove: true,
    label: ports.movedLabel,
    entityId: id,
    undo: () => replay(restored),
    redo: () => replay(() => after),
  });
}

export async function moveTreeNode(
  selection: string | readonly string[],
  parentId: string | null,
  afterId: string | null | undefined,
  ports: MoveTreeNodePorts,
): Promise<void> {
  const ids = typeof selection === "string" ? [selection] : [...selection];
  if (!ids.length) return;
  if (!canScheduleQuiescenceMutation() && !isOnlyNarrativeSnapshotPending()) {
    throw new TreePlacementRefused();
  }
  const current = capturePlacementScope();
  await runTreePlacement("move", async () => {
    if (isOnlyNarrativeSnapshotPending()) await waitForSnapshot();
    if (!current() || ports.isReplaying()) throw new TreePlacementRefused();
    const authority = ports.tryAcquireNavigationAuthority();
    if (!authority) throw new TreePlacementRefused();
    try {
      const refresh = pendingPlacementRefresh();
      if (refresh) await refresh();
      let anchor = afterId;
      for (const id of ids) {
        await moveOne(id, parentId, anchor, ports, current);
        if (anchor !== undefined) anchor = id;
      }
    } finally {
      authority.release();
    }
  });
}
