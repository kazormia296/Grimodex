/**
 * 削除する場面（フォルダ配下を含む）を、開示場面にしている出来事の件数。
 * 遅延 chunk の中だけで使う（起動時の graph には入れない）。
 *
 * 有効な開示場面は、作者の欄が先で、空なら旧欄（効果の決まりは読む側と同じ）。
 * 読めなかった時は unknown（件数なしの確認）。年表が空なら count 0（確認なし）。
 */
import { listEvents } from "@/features/chronicle/api";
import { useTreeStore } from "./treeStore";
import type { RevealCount } from "./deleteRevealText";

export type { RevealCount };

interface NodeLike {
  readonly id: string;
  readonly parentId?: string | null;
}

/** ids と、その配下（フォルダの中身）の id の集合。 */
export function collectDeletedIds(
  ids: readonly string[],
  nodes: readonly NodeLike[],
): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const list = childrenOf.get(node.parentId) ?? [];
    list.push(node.id);
    childrenOf.set(node.parentId, list);
  }
  const out = new Set<string>();
  const stack = [...ids];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of childrenOf.get(id) ?? []) stack.push(child);
  }
  return out;
}

/** 有効な開示場面の id。作者の欄が空なら旧欄。両方空なら null。 */
export function effectiveRevealSceneId(event: {
  readonly authorRevealSceneId?: string | null;
  readonly revealSceneId?: string | null;
}): string | null {
  return event.authorRevealSceneId || event.revealSceneId || null;
}

export async function countRevealEvents(
  projectId: string,
  ids: readonly string[],
  nodes: readonly NodeLike[],
): Promise<RevealCount> {
  let events: Awaited<ReturnType<typeof listEvents>>;
  try {
    events = await listEvents(projectId);
  } catch {
    return { kind: "unknown" };
  }
  const deleted = collectDeletedIds(ids, nodes);
  const count = events.filter((event) => {
    const scene = effectiveRevealSceneId(event);
    return scene !== null && deleted.has(scene);
  }).length;
  return { kind: "count", count };
}

/** 確認の中身の比較に使う、対象の集合（配下を含む）の印と件数。 */
export interface DeleteSnapshot {
  /** 削除の対象（配下を含む）の id をソートして並べた印。集合の同一性を比べる。 */
  readonly key: string;
  readonly reveal: RevealCount;
}

/**
 * 対象の集合（配下を含む）と件数を、同じ時点の状態から数える。
 * 確認を開いた時の値と、確定の時に数え直した値を比べるために使う。
 */
export async function snapshotForDelete(
  projectId: string,
  ids: readonly string[],
  nodes: readonly NodeLike[],
): Promise<DeleteSnapshot> {
  const key = [...collectDeletedIds(ids, nodes)].sort().join("\u0000");
  const reveal = await countRevealEvents(projectId, ids, nodes);
  return { key, reveal };
}

/** 今の作品の場面の状態から、削除する ids（配下を含む）の件数を数える。 */
export function countDeleteRevealForIds(
  ids: readonly string[],
): Promise<RevealCount> {
  const { projectId, nodes } = useTreeStore.getState();
  return countRevealEvents(projectId, ids, nodes);
}
