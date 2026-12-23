import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db/client";
import {
  codexDetailDefinitions,
  codexDetailValues,
  codexEntries,
  codexEntryPhases,
  codexPhaseDetailOverrides,
  type CodexEntryPhase,
} from "@/db/schema";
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

  const definitions = await db
    .select({ id: codexDetailDefinitions.id })
    .from(codexDetailDefinitions)
    .where(
      and(
        eq(codexDetailDefinitions.projectId, projectId),
        eq(codexDetailDefinitions.includeInContext, 1),
      ),
    );
  // 定義の削除で値も消えるため、値そのものではなく両時点の所属を控える。
  const values = await db
    .select({
      entryId: codexDetailValues.entryId,
      definitionId: codexDetailValues.definitionId,
    })
    .from(codexDetailValues)
    .innerJoin(codexEntries, eq(codexEntries.id, codexDetailValues.entryId))
    .where(
      and(
        eq(codexEntries.projectId, projectId),
        isNotNull(codexDetailValues.value),
      ),
    );
  const overrides = await db
    .select({
      entryId: codexEntryPhases.entryId,
      definitionId: codexPhaseDetailOverrides.definitionId,
    })
    .from(codexPhaseDetailOverrides)
    .innerJoin(
      codexEntryPhases,
      eq(codexEntryPhases.id, codexPhaseDetailOverrides.phaseId),
    )
    .innerJoin(codexEntries, eq(codexEntries.id, codexEntryPhases.entryId))
    .where(
      and(
        eq(codexEntries.projectId, projectId),
        isNotNull(codexPhaseDetailOverrides.value),
      ),
    );
  return {
    entries,
    tree,
    resolutionMode: project.phaseResolutionMode,
    includedDefinitions: new Set(definitions.map(({ id }) => id)),
    detailOwners: values.concat(overrides),
  };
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
  for (const snapshot of [base, now]) {
    for (const { entryId, definitionId } of snapshot.detailOwners) {
      if (
        base.includedDefinitions.has(definitionId) &&
        !now.includedDefinitions.has(definitionId)
      ) {
        changedIds.add(entryId);
      }
    }
  }
  // 参照欄の対象は、場面に選ばれていない項目も含む。
  const candidates = new Set([
    ...ids,
    ...base.entries.keys(),
    ...now.entries.keys(),
  ]);
  let excludedCount = 0;
  for (const id of candidates) {
    const before = base.entries.get(id);
    const after = now.entries.get(id);
    if (
      changedIds.has(id) ||
      !before ||
      !after ||
      before.contextMode !== after.contextMode ||
      JSON.stringify(before.phases) !== JSON.stringify(after.phases)
    ) {
      changedIds.add(id);
      if (ids.has(id)) excludedCount++;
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
