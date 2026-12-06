import { useMemo } from "react";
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
  const sceneTitleOf = useMemo(() => {
    const titles = new Map(nodes.map((node) => [node.id, node.title]));
    return (id: string): string | null => titles.get(id) || null;
  }, [nodes]);
  return (
    <SceneInterpretationSection
      projectId={projectId}
      sceneId={sceneId}
      sceneTitleOf={sceneTitleOf}
    />
  );
}
