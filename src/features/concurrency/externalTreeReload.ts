import {
  parseChangePayload,
  payloadString,
  payloadStringArray,
} from "./changeEventPayload";
import type { ChangeEventRow } from "./externalWriteFeedRead";

type Parents = ReadonlyMap<string, string | null>;

function underRoot(
  sceneId: string,
  rootId: string,
  changes: Parents,
  lastParents?: Parents,
) {
  const seen = new Set<string>();
  let id = sceneId;
  while (id !== rootId) {
    if (seen.has(id)) return false;
    seen.add(id);
    // 最上位への移動（null）も、移動前の親より優先する。
    const parent = changes.has(id) ? changes.get(id) : lastParents?.get(id);
    if (!parent) return false;
    id = parent;
  }
  return true;
}

/** 再読込後の木に残らない作成・移動も、削除行までの順で適用する。 */
export function deletedSceneRoots(
  events: readonly ChangeEventRow[],
  projectId: string,
  sceneId: string,
  lastParents?: Parents,
) {
  const changes = new Map<string, string | null>();
  const roots = new Set<string>();
  for (const event of events) {
    if (event.projectId !== projectId || event.domain !== "tree") continue;
    const { opType, entityId } = event;
    if (opType === "tree.node.create" || opType === "tree.node.patch") {
      if (!entityId) continue;
      const data = parseChangePayload(event.payload);
      let after: unknown = data;
      if (opType === "tree.node.patch") {
        if (!payloadStringArray(data, "fields").includes("parentId")) continue;
        after = data?.after;
      }
      if (after && typeof after === "object" && "parentId" in after) {
        const parent = after.parentId;
        if (parent === null || typeof parent === "string")
          changes.set(entityId, parent);
      }
      continue;
    }
    if (opType !== "tree.node.delete") continue;
    const payload = parseChangePayload(event.payload);
    const rootId = entityId ?? event.sceneId ?? payloadString(payload, "id");
    const ids = payloadStringArray(payload, "deletedIds");
    if (ids.length) {
      if (ids.includes(sceneId)) roots.add(rootId ?? sceneId);
    } else if (rootId && underRoot(sceneId, rootId, changes, lastParents)) {
      roots.add(rootId);
    }
  }
  return roots;
}
