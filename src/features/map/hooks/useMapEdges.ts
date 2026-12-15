import { useMemo } from "react";
import type { Edge, Node } from "@xyflow/react";
import { buildMapEdgesFromData } from "../boardToReactFlow";
import { pendingEdgeLabelEdits, type EdgeLabelEditRequest } from "../mapApi";
import type { ShowFlags, MapNodePositionRecord } from "../types";
import type { LatestValueDraftPersistContext } from "@/application/lifecycle/latestValueDraftController";

interface UseMapEdgesInput {
  codexEntries: {
    id: string;
    name: string;
    type: string;
    parentId?: string | null;
    tagsCache?: string | null;
  }[];
  treeNodes: {
    id: string;
    nodeType: string;
    title: string;
    synopsis?: string | null;
  }[];
  snippetEntries: { sceneId?: string | null; content: string }[];
  phasesByEntry: Record<
    string,
    { id: string; label?: string | null; anchorNodeId?: string | null }[]
  >;
  userEdges: {
    id: string;
    fromPositionId: string;
    toPositionId: string;
    forwardLabel?: string | null;
    backwardLabel?: string | null;
    style: string;
    color: string;
    direction: string;
  }[];
  codexRelations?: {
    id: string;
    fromCodexId: string;
    toCodexId: string;
    label?: string | null;
    relationType: string;
  }[];
  positions: MapNodePositionRecord[];
  show: ShowFlags;
  onUserEdgeLabelSave?: (
    edgeId: string,
    field: "forwardLabel" | "backwardLabel",
    label: string | null,
    context?: LatestValueDraftPersistContext,
  ) => void | Promise<void>;
}

export function requestEdgeLabelEdit(
  edges: Edge[],
  nodes: Pick<Node, "id" | "hidden">[],
  edgeId: string,
  field: EdgeLabelEditRequest["field"],
) {
  pendingEdgeLabelEdits.clear();
  const edge = edges.find((e) => e.id === `user:${edgeId}`);
  // メニューを開いた後に線や端点が消えると、UserEdge 自体がマウントされない。
  const visible = (id: string) => nodes.some((n) => n.id === id && !n.hidden);
  if (!edge || edge.hidden || !visible(edge.source) || !visible(edge.target)) {
    return false;
  }
  pendingEdgeLabelEdits.set(edgeId, { field });
  return true;
}

export function useMapEdges({
  codexEntries,
  treeNodes,
  snippetEntries,
  phasesByEntry,
  userEdges,
  codexRelations,
  positions,
  show,
  onUserEdgeLabelSave,
}: UseMapEdgesInput): Edge[] {
  return useMemo(() => {
    const edges = buildMapEdgesFromData({
      codexEntries,
      treeNodes,
      snippetEntries,
      phasesByEntry,
      userEdges,
      positions,
      show,
      codexRelations,
    });

    return edges.map((edge) => {
      if (edge.type !== "user" || !edge.id.startsWith("user:")) return edge;
      const edgeId = edge.id.slice("user:".length);
      const nextData = {
        ...edge.data,
        editRequest: pendingEdgeLabelEdits.get(edgeId) ?? null,
        ...(onUserEdgeLabelSave
          ? {
              onLabelSave: (
                field: "forwardLabel" | "backwardLabel",
                label: string | null,
                context?: LatestValueDraftPersistContext,
              ) => onUserEdgeLabelSave(edgeId, field, label, context),
            }
          : {}),
      };
      return { ...edge, data: nextData };
    });
  }, [
    codexEntries,
    treeNodes,
    snippetEntries,
    phasesByEntry,
    userEdges,
    codexRelations,
    positions,
    show,
    onUserEdgeLabelSave,
  ]);
}
