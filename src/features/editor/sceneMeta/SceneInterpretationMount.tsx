import { useLayoutEffect, useMemo, useState } from "react";
import { useChronicleExtractionStore } from "@/features/chronicle/chronicleExtractionStore";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { SceneInterpretationSection } from "./SceneInterpretationSection";

interface SceneInterpretationMountProps {
  readonly projectId: string;
  readonly sceneId: string;
}

/**
 * The connection of the section 「この場面の解釈」 to the Scene detail pane. It is
 * loaded lazily by `SceneMetaPanel` (like `SceneScopeEditor`), so the pane's
 * startup code only holds the `lazy()` call: the lookup of Scene names from the
 * tree, the shell, and everything behind it stay out of the startup JS graph.
 */
export function SceneInterpretationMount({
  projectId,
  sceneId,
}: SceneInterpretationMountProps) {
  const nodes = useTreeStore((state) => state.nodes);
  const chronicleRevision = useChronicleStore((state) => state.revisionCounter);
  const [refresh, setRefresh] = useState(0);
  useLayoutEffect(() => {
    const signal = () => setRefresh((value) => value + 1);
    const unsubscribe = useChronicleExtractionStore.subscribe(
      (state, previous) => {
        if (
          state.projection?.projectId === projectId &&
          (state.projection.runId !== previous.projection?.runId ||
            state.reviewMutationCount < previous.reviewMutationCount)
        ) {
          signal();
        }
      },
    );
    window.addEventListener("focus", signal);
    return () => {
      window.removeEventListener("focus", signal);
      unsubscribe();
    };
  }, [projectId]);
  const sceneTitleOf = useMemo(() => {
    const titles = new Map(
      nodes
        .filter(
          (node) => node.projectId === projectId && node.nodeType === "scene",
        )
        .map((node) => [node.id, node.title]),
    );
    return (id: string): string | null => titles.get(id) || null;
  }, [nodes, projectId]);
  return (
    <SceneInterpretationSection
      projectId={projectId}
      sceneId={sceneId}
      sceneTitleOf={sceneTitleOf}
      refreshKey={`${chronicleRevision}:${refresh}`}
    />
  );
}
