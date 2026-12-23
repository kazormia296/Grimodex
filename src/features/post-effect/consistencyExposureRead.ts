import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { codexEntries, type CodexEntryPhase } from "@/db/schema";
import { listPhasesByEntryIds } from "@/features/codex/phaseApi";
import {
  readProjectModeRow,
  readTreeRows,
} from "@/../electron/shared/readDomain/core/readInputsReader";

type ExposurePhase = Pick<
  CodexEntryPhase,
  "id" | "anchorNodeId" | "contextModeOverride"
>;

export async function readExposureInputs(projectId: string) {
  const rows = await db
    .select({ id: codexEntries.id, contextMode: codexEntries.contextMode })
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));
  const entries = new Map<
    string,
    { contextMode: string; phases: ExposurePhase[] }
  >();
  for (const { id, contextMode } of rows) {
    entries.set(id, { contextMode, phases: [] });
  }

  const byId = (a: { id: string }, b: { id: string }) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const phases = await listPhasesByEntryIds([...entries.keys()]);
  for (const { entryId, id, anchorNodeId, contextModeOverride } of phases.sort(
    byId,
  )) {
    entries
      .get(entryId)!
      .phases.push({ id, anchorNodeId, contextModeOverride });
  }
  const tree = (await readTreeRows(db, projectId))
    .sort(byId)
    .map((node) => [
      node.id,
      node.parentId,
      node.nodeType,
      node.sortOrder,
      node.storyTimeOrder,
      node.archivedAt,
    ]);
  const project = await readProjectModeRow(db, projectId);
  if (!project) throw new Error("Project not found");
  return { entries, tree, resolutionMode: project.phaseResolutionMode };
}

type ExposureInputs = Awaited<ReturnType<typeof readExposureInputs>>;

export function listChangedEntryIds(
  base: ExposureInputs,
  now: ExposureInputs,
  ids: ReadonlySet<string>,
) {
  const orderChanged =
    base.resolutionMode !== now.resolutionMode ||
    JSON.stringify(base.tree) !== JSON.stringify(now.tree);
  const changedIds = new Set<string>();
  let excludedCount = 0;
  for (const id of ids) {
    const before = base.entries.get(id);
    const after = now.entries.get(id);
    if (
      !before ||
      !after ||
      before.contextMode !== after.contextMode ||
      JSON.stringify(before.phases) !== JSON.stringify(after.phases)
    ) {
      changedIds.add(id);
      excludedCount++;
    } else if (
      orderChanged &&
      before.phases.some((phase) => phase.contextModeOverride !== null)
    ) {
      // Phase は同一なので、順序だけによる除外は件数に含めない。
      changedIds.add(id);
    }
  }
  return { changedIds, excludedCount };
}
