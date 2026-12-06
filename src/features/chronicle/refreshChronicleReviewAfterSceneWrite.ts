import { useChronicleExtractionStore } from "./chronicleExtractionStore";

export async function refreshChronicleReviewAfterSceneWrite(
  projectId: string,
  runIds: readonly string[],
): Promise<void> {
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
