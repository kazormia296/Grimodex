import { savePlacedBeatPreviewOnly } from "@/features/tree/api";
import { extractPlacedBeatPreview } from "@/features/editor/beat/placedBeatPreview";
import { useTreeStore } from "@/features/tree/treeStore";
import type { LoadedEditorBinding } from "./document/types";

interface PlacedBeatPreviewBackfillServices {
  savePlacedBeatPreviewOnly: (
    sceneId: string,
    payload: {
      placedBeatPreview: string | null;
      projectId: string;
      baseVersion: number;
    },
  ) => Promise<Awaited<ReturnType<typeof savePlacedBeatPreviewOnly>>>;
}

const defaultServices: PlacedBeatPreviewBackfillServices = {
  savePlacedBeatPreviewOnly,
};

export async function backfillPlacedBeatPreview(
  binding: Extract<LoadedEditorBinding, { kind: "tree" }>,
  projectId: string,
  placedBeatPreview: string,
  services: PlacedBeatPreviewBackfillServices = defaultServices,
): Promise<Extract<LoadedEditorBinding, { kind: "tree" }>> {
  if (!projectId) {
    throw new Error(`Scene project identity is unavailable: ${binding.id}`);
  }
  const persisted = await services.savePlacedBeatPreviewOnly(binding.id, {
    placedBeatPreview,
    projectId,
    baseVersion: binding.loadedVersion,
  });
  return { ...binding, loadedVersion: persisted.contentVersion };
}

export function fillPlacedBeatPreview(sceneId: string, docJson: unknown): void {
  if (useTreeStore.getState().nodePreviews[sceneId]?.placed != null) return;
  const preview = extractPlacedBeatPreview(docJson);
  if (preview !== "[]") {
    useTreeStore.getState().setNodePreview(sceneId, { placed: preview });
  }
}
