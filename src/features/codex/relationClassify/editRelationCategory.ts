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

export async function listCategoryNames(projectId: string) {
  const rows = await listCodexRelations(projectId);
  return [
    ...new Set(
      rows.flatMap(({ category }) => (category === null ? [] : [category])),
    ),
  ].sort(compareCodePoints);
}

export interface CategoryAtOpen {
  category: string | null;
  source: "ai" | "human" | null;
  name?: string;
}

export async function editRelationCategory(
  projectId: string,
  id: string,
  category: string | null,
  expected: CategoryAtOpen,
) {
  const value =
    category === null ? null : checkName(category, CATEGORY_LENGTH).name;
  if (value === undefined) throw new Error("Invalid category");
  const revision = getProjectRevision();
  const workspace = useWorkspaceStore.getState().workspaceOpenRevision;
  const rows = await listCodexRelations(projectId);
  const row = rows.find((item) => item.id === id);
  if (
    !row ||
    row.category !== expected.category ||
    row.categorySource !== expected.source ||
    (expected.name !== undefined && !matchesRelationName(row, expected.name))
  )
    throw new Error("No current relation");
  const state = useWorkspaceStore.getState();
  if (
    getCurrentProjectId() !== projectId ||
    revision !== getProjectRevision() ||
    state.workspaceSwitchInProgress ||
    state.workspaceOpenRevision !== workspace
  )
    throw new Error("Project changed");
  const { appliedIds } = await setCodexRelationCategories(projectId, "human", [
    { id, baseVersion: row.version, category: value },
  ]);
  if (!appliedIds.includes(id)) throw new Error("No current relation");
}
