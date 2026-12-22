import { useEffect, useLayoutEffect, useState } from "react";
import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import { listEvents } from "@/features/chronicle/api";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";

interface TitleSnapshot {
  readonly workspacePath: string | null;
  readonly projectId: string;
  readonly sceneId: string;
  /** `null` when the chronicle could not be read. */
  readonly titles: ReadonlyMap<string, string> | null;
}

/**
 * The numbers of the chronicle events the cards may show as candidates: those of
 * the cards not yet in the chronicle. A change of this key is a change of the
 * candidates, and then the chronicle is read again.
 */
function candidateEventKey(items: readonly SceneProposalItem[]): string {
  return items
    .filter((item) => item.chronicleState === "not-applied")
    .flatMap((item) => item.existingEvents.map((hint) => hint.eventId))
    .join("\n");
}

/** The titles of the chronicle's events by number; `null` when it cannot be read. */
export async function readEventTitles(
  projectId: string,
): Promise<ReadonlyMap<string, string> | null> {
  try {
    const rows = await listEvents(projectId);
    return new Map(rows.map((row): [string, string] => [row.id, row.title]));
  } catch {
    return null;
  }
}

/**
 * U4a: the titles of the chronicle's events, for the candidate rows of the cards.
 * The chronicle is read only while the section is open and a card has a
 * candidate. A result belongs to the workspace, the project and the Scene it was
 * read for: once any of them changes, it is not returned, and a read that
 * finishes late is dropped. `null` means there are no titles to show (not read
 * yet, or the read failed).
 */
export function useSceneEventTitles({
  workspacePath,
  projectId,
  sceneId,
  enabled,
  items,
}: {
  readonly workspacePath: string | null;
  readonly projectId: string | null;
  readonly sceneId: string | null;
  readonly enabled: boolean;
  readonly items: readonly SceneProposalItem[];
}): ReadonlyMap<string, string> | null {
  const [snapshot, setSnapshot] = useState<TitleSnapshot | null>(null);
  useLayoutEffect(() => {
    setSnapshot(null);
  }, [workspacePath, projectId, sceneId]);
  const key = enabled ? candidateEventKey(items) : "";
  // A title changed in the chronicle keeps its number, so while there are
  // candidates a change of the chronicle reads the titles again.
  const chronicleRevision = useChronicleStore((state) => state.revisionCounter);
  const revision = key ? chronicleRevision : 0;
  useEffect(() => {
    if (!key || !projectId || !sceneId) return;
    const scene = { workspacePath, projectId, sceneId };
    let current = true;
    void readEventTitles(scene.projectId).then((titles) => {
      if (current) setSnapshot({ ...scene, titles });
    });
    return () => {
      current = false;
    };
  }, [workspacePath, projectId, sceneId, key, revision]);
  return snapshot &&
    snapshot.workspacePath === workspacePath &&
    snapshot.projectId === projectId &&
    snapshot.sceneId === sceneId
    ? snapshot.titles
    : null;
}
