import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import {
  narrativeSceneScopeBindings as binding,
  treeNodes as tree,
} from "@/db/schema";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { awaitPendingSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { isObjectArray, rejectBeat } from "./applyBeatOperation";
import { listPlacedBeatsFromJson } from "./listPlacedBeats";

function validNodes(nodes: unknown): boolean {
  return (
    isObjectArray(nodes) &&
    nodes.every(
      (node) =>
        typeof node.type === "string" &&
        (node.content === undefined || validNodes(node.content)),
    )
  );
}

function readPlacedIds(content: string) {
  try {
    const doc: unknown = JSON.parse(content === "" ? "{}" : content);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    if (!Object.keys(doc).length) return new Set<string>();
    if (!("type" in doc) || doc.type !== "doc") return null;
    if ("content" in doc && !validNodes(doc.content)) return null;
    return new Set(listPlacedBeatsFromJson(doc).map((beat) => beat.beatId));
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
      and(eq(binding.sceneId, tree.id), eq(binding.projectId, tree.projectId)),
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
  let beats: unknown;
  try {
    beats = JSON.parse(row.unplacedBeatsDoc);
  } catch {
    return rejectBeat("invalid-beats");
  }
  if (!isObjectArray(beats)) return rejectBeat("invalid-beats");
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
