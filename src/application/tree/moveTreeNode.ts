import type { TreeNodeData } from "@/features/tree/treeStore";
import { cmpKeys, generateKeyBetween } from "@/features/tree/fractionalIndex";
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
  ): Promise<{ updatedAt?: string } | undefined>;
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
  const save = async (placement: Placement) => {
    const target = placement.parentId;
    const valid =
      target === null ||
      ports
        .getNodes()
        .some(
          (n) =>
            n.id === target &&
            n.nodeType === "folder" &&
            n.projectId === node.projectId,
        );
    if (!current() || !valid) throw new TreePlacementRefused();
    const persisted = await ports.persist(id, placement);
    if (!persisted || !current()) throw new TreePlacementRefused();
    // 道具の公開判定にも使うため、確定した順だけを反映する。
    const next = ports.getNodes().map((n) =>
      n.id === id
        ? {
            ...n,
            ...placement,
            updatedAt: persisted.updatedAt ?? n.updatedAt,
          }
        : n,
    );
    ports.applyNodes(next);
    ports.recomputeSceneOrder(next);
  };
  const replay = async (placement: Placement) => {
    const lease = ports.tryAcquireNavigationAuthority();
    if (!lease) throw new TreePlacementRefused();
    try {
      await save(placement);
    } catch (cause) {
      throw new TreePlacementRefused("Tree move refused", { cause });
    } finally {
      lease.release();
    }
  };
  await save(after);
  ports.pushHistory({
    kind: "scenes",
    treeMove: true,
    label: ports.movedLabel,
    entityId: id,
    undo: () => replay(before),
    redo: () => replay(after),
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
