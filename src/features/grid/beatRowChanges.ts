import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import type { changeEvents } from "@/db/schema";
import {
  parseChangePayload,
  payloadString,
  payloadStringArray,
} from "@/features/concurrency/changeEventPayload";
import { subscribeExternalWrites } from "@/features/concurrency/externalWriteListReloads";

// null は場面を特定できない変更。entityId が一括操作や台帳を指す場合がある。
function targets({
  domain,
  opType,
  sceneId,
  payload,
}: typeof changeEvents.$inferSelect): string[] | null {
  if (domain === "tree") {
    if (opType === "tree.aiPlanUndo") {
      return payloadStringArray(parseChangePayload(payload), "affectedIds");
    }
    if (opType === "tree.node.delete") {
      // 削除後の sceneId は null。renderer の { id } だけでは子孫が分からない。
      const ids = payloadStringArray(parseChangePayload(payload), "deletedIds");
      return ids.length ? ids : null;
    }
  }
  if (domain === "revision" && opType === "project.snapshot.restore")
    return null;
  if (
    domain === "tree" ||
    domain === "editor" ||
    (domain === "revision" && opType === "content.restore") ||
    (domain === "mount" && opType === "file.import") ||
    (domain === "trash" && opType === "trash.restore")
  ) {
    return sceneId ? [sceneId] : [];
  }
  if (domain === "grid") {
    const data = parseChangePayload(payload);
    const ids = [
      ...payloadStringArray(data, "createdIds"),
      ...payloadStringArray(data, "updatedIds"),
    ];
    return ids.length ? ids : null;
  }
  if (domain === "event" && opType === "chronicle.bulk") {
    return payloadStringArray(parseChangePayload(payload), "sceneIds");
  }
  if (
    domain === "codex" &&
    (opType === "codex.renamePropagate" || opType === "codex.renameUndo")
  )
    return null;
  if (domain === "narrative") {
    if (opType === "narrative.commit.undo") return null;
    if (opType === "narrative.commit.apply") {
      return payloadStringArray(parseChangePayload(payload), "entityIds");
    }
    if (opType === "narrative.commit.redo") {
      const restored = parseChangePayload(payload)?.restored;
      if (!Array.isArray(restored)) return null;
      const ids: string[] = [];
      for (const entry of restored) {
        const id = payloadString(entry, "entityId");
        if (id) ids.push(id);
      }
      return ids;
    }
  }
  return [];
}

export function subscribeBeatRowChanges(
  enqueue: (id: string) => void,
  refresh: () => void,
) {
  return subscribeExternalWrites((events) => {
    for (const event of events) {
      if (event.projectId !== getLoadedProjectId()) continue;
      const ids = targets(event);
      if (!ids) return refresh();
      ids.forEach(enqueue);
    }
  });
}
