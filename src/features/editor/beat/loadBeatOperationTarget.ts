import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import {
  narrativeSceneScopeBindings as binding,
  treeNodes as tree,
} from "@/db/schema";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { awaitPendingSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { isObjectArray, rejectBeat } from "./applyBeatOperation";
import { listPlacedBeatsFromJson } from "./listPlacedBeats";

function collectBeats(
  nodes: unknown,
  beats: Record<string, unknown>[],
): boolean {
  return (
    isObjectArray(nodes) &&
    nodes.every((node) => {
      if (typeof node.type !== "string") return false;
      if (node.type === "sceneBeat") beats.push(node);
      return node.content === undefined || collectBeats(node.content, beats);
    })
  );
}

function readPlacedIds(content: string) {
  try {
    const doc: unknown = JSON.parse(content === "" ? "{}" : content);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    if (!Object.keys(doc).length) return new Set<string>();
    if (!("type" in doc) || doc.type !== "doc") return null;
    const beats: Record<string, unknown>[] = [];
    if ("content" in doc && !collectBeats(doc.content, beats)) return null;
    const placed = listPlacedBeatsFromJson({ content: beats });
    return new Set(placed.map((beat) => beat.beatId));
  } catch {
    return null;
  }
}

/** 親を含む経路の生存は、この読取ではなく Native の書込時に照合する。 */
export async function loadBeatOperationTarget(sceneId: string) {
  await awaitPendingSceneContentWrite(sceneId);
  const [row] = await db
    .select({
      projectId: tree.projectId,
      version: tree.version,
      content: tree.content,
      unplacedBeatsDoc: tree.unplacedBeatsDoc,
      nodeType: tree.nodeType,
      archivedAt: tree.archivedAt,
      sourceUri: tree.sourceUri,
      sceneIncarnationId: binding.sceneIncarnationId,
    })
    .from(tree)
    .leftJoin(
      binding,
      and(
        eq(binding.sceneId, tree.id),
        eq(binding.projectId, tree.projectId),
        sql`typeof(${binding.sceneIncarnationId}) = 'text'`,
      ),
    )
    .where(eq(tree.id, sceneId));
  if (!row) return rejectBeat("missing-scene");
  if (row.nodeType !== "scene") return rejectBeat("not-scene");
  if (row.archivedAt !== null) return rejectBeat("archived");
  const { projectId, version, content, sceneIncarnationId } = row;
  if (typeof sceneIncarnationId !== "string" || !sceneIncarnationId.trim())
    return rejectBeat("missing-binding");
  const placedBeatIds = readPlacedIds(content);
  if (!placedBeatIds) return rejectBeat("invalid-content");
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.unplacedBeatsDoc);
  } catch {
    return rejectBeat("invalid-beats");
  }
  if (!Array.isArray(parsed)) return rejectBeat("invalid-beats");
  // 壊れた要素（null や非オブジェクト）は飛ばす。置き場の読込み（setLoadedBeats）と同じ規則。
  const beats = parsed.filter(
    (beat) => beat != null && typeof beat === "object",
  );
  // 配列の要素の行はここでは拒まない。書く時に applyBeatOperation が invalid-beats で拒む（W10a-1 D3）。
  return {
    status: "loaded",
    projectId,
    version,
    content,
    beats,
    placedBeatIds,
    expectedTarget: {
      liveSceneFileBacked: isFileBackedNode(row.sourceUri),
      sceneIncarnationId,
    },
  } as const;
}
