import { extractPlacedBeatPreview } from "@/features/editor/beat/placedBeatPreview";
import { useTreeStore } from "@/features/tree/treeStore";

export function fillPlacedBeatPreview(sceneId: string, docJson: unknown): void {
  if (useTreeStore.getState().nodePreviews[sceneId]?.placed != null) return;
  const preview = extractPlacedBeatPreview(docJson);
  if (preview !== "[]") {
    useTreeStore.getState().setNodePreview(sceneId, { placed: preview });
  }
}
