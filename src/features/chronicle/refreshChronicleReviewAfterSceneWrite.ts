import { useChronicleExtractionStore } from "./chronicleExtractionStore";
import { noteChronicleSceneWrite } from "./chronicleSceneWriteEpoch";

export async function refreshChronicleReviewAfterSceneWrite(
  projectId: string,
  runIds: readonly string[],
): Promise<void> {
  if (runIds.length === 0) return;
  noteChronicleSceneWrite();
  const isAffected = () => {
    const { projection } = useChronicleExtractionStore.getState();
    return (
      projection?.projectId === projectId && runIds.includes(projection.runId)
    );
  };
  if (!isAffected()) return;
  try {
    const { refreshChronicleReview } = await import("./chronicleExtractionApi");
    if (isAffected()) await refreshChronicleReview(isAffected);
  } catch {
    // The scene still needs to re-read even if the review chunk fails to load.
  }
}
