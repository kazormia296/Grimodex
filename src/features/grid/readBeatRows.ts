import { inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { treeNodes as tree } from "@/db/schema";
import { isObjectArray } from "@/features/editor/beat/applyBeatOperation";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { awaitPendingSceneContentWrite } from "@/features/tree/pendingSceneWrites";

export interface BeatRow {
  id: string;
  projectId: string;
  parentId: string | null;
  nodeType: string;
  archivedAt: string | null;
  fileBacked: boolean;
  version: number;
  beats: Record<string, unknown>[] | null;
  content?: string;
}

function parseBeats(doc: string) {
  try {
    const beats: unknown = JSON.parse(doc);
    return isObjectArray(beats) ? beats : null;
  } catch {
    return null;
  }
}

/** 欠落は Map に含めず、配列不明は beats: null。本文照合時は版・配列も同じ行から取り直す。 */
export async function readBeatRows(
  ids: readonly string[],
  { includeContent = false } = {},
): Promise<Map<string, BeatRow>> {
  const uniqueIds = [...new Set(ids)];
  await Promise.all(uniqueIds.map(awaitPendingSceneContentWrite));

  const result = new Map<string, BeatRow>();
  const CHUNK = 500;
  for (let i = 0; i < uniqueIds.length; i += CHUNK) {
    const rows = await db
      .select({
        id: tree.id,
        projectId: tree.projectId,
        parentId: tree.parentId,
        nodeType: tree.nodeType,
        archivedAt: tree.archivedAt,
        sourceUri: tree.sourceUri,
        version: tree.version,
        unplacedBeatsDoc: tree.unplacedBeatsDoc,
        ...(includeContent ? { content: tree.content } : {}),
      })
      .from(tree)
      .where(inArray(tree.id, uniqueIds.slice(i, i + CHUNK)));
    for (const { sourceUri, unplacedBeatsDoc, ...row } of rows) {
      result.set(row.id, {
        ...row,
        fileBacked: isFileBackedNode(sourceUri),
        beats: parseBeats(unplacedBeatsDoc),
      });
    }
  }
  return result;
}
