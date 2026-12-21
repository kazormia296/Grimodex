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

/**
 * 削除する ids（配下を含む）の件数を数える。
 *
 * 集合は、年表を読み終えた後の今の木から作る（待つ前の木を使わない）。読み終えた時に
 * 作品が変わっていたら null（その結果では確認を開かず、削除の判断にも使わない）。
 * 年表が読めない時は unknown。
 */
export async function countRevealEvents(
  projectId: string,
  ids: readonly string[],
): Promise<RevealCount | null> {
  let events: Awaited<ReturnType<typeof listEvents>> | null;
  try {
    events = await listEvents(projectId);
  } catch {
    events = null;
  }
  const state = useTreeStore.getState();
  if (state.projectId !== projectId) return null;
  if (events === null) return { kind: "unknown" };
  const deleted = collectDeletedIds(ids, state.nodes);
  const count = events.filter((event) => {
    const scene = effectiveRevealSceneId(event);
    return scene !== null && deleted.has(scene);
  }).length;
  return { kind: "count", count };
}
