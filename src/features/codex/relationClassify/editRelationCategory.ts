import {
  getCurrentProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  listCodexRelations,
  setCodexRelationCategories,
} from "../codexRelationApi";
import { CATEGORY_LENGTH, checkName, compareCodePoints } from "./names";
import { matchesRelationName } from "./buildRelationClassifyList";
import { WRITE_LIMIT } from "./relationClassifyData";

export async function listCategoryNames(projectId: string) {
  const rows = await listCodexRelations(projectId);
  return [
    ...new Set(
      rows.flatMap(({ category }) => (category === null ? [] : [category])),
    ),
  ].sort(compareCodePoints);
}

export async function editRelationCategory(
  projectId: string,
  ids: readonly string[],
  category: string | null,
  expected?: { name: string; category: string },
): Promise<{ updated: string[]; pending: number }> {
  const value =
    category === null ? null : checkName(category, CATEGORY_LENGTH).name;
  if (value === undefined) throw new Error("Invalid category");
  const revision = getProjectRevision();
  const workspace = useWorkspaceStore.getState().workspaceOpenRevision;
  const updated: string[] = [];
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += WRITE_LIMIT) {
    const batch = new Set(unique.slice(start, start + WRITE_LIMIT));
    try {
      const rows = await listCodexRelations(projectId);
      const items = rows
        .filter(
          (row) =>
            batch.has(row.id) &&
            (!expected ||
              (row.categorySource === "ai" &&
                row.category === expected.category &&
                matchesRelationName(row, expected.name))),
        )
        .map((row) => ({
          id: row.id,
          baseVersion: row.version,
          category: value,
        }));
      if (!items.length) continue;
      const state = useWorkspaceStore.getState();
      if (
        getCurrentProjectId() !== projectId ||
        revision !== getProjectRevision() ||
        state.workspaceSwitchInProgress ||
        state.workspaceOpenRevision !== workspace
      )
        throw new Error("Project changed");
      const { appliedIds } = await setCodexRelationCategories(
        projectId,
        "human",
        items,
      );
      updated.push(...appliedIds);
    } catch (error) {
      if (!updated.length) throw error;
      return { updated, pending: unique.length - start };
    }
  }
  if (!updated.length) throw new Error("No current relation");
  return { updated, pending: 0 };
}
