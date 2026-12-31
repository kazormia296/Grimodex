import { listCodexContextSnapshot } from "../api";
import { listCodexRelations } from "../codexRelationApi";
import { buildRelationClassifyList } from "./buildRelationClassifyList";

export type ClassificationList = Awaited<
  ReturnType<typeof readClassificationList>
>;
export const WRITE_LIMIT = 500;

export async function readClassificationList(
  projectId: string,
  triedNames?: ReadonlySet<string>,
  ids?: ReadonlySet<string>,
) {
  const relations = await listCodexRelations(projectId);
  const { entries, phases } = await listCodexContextSnapshot(projectId);
  return {
    ...buildRelationClassifyList({
      entries,
      phases,
      triedNames,
      relations: ids ? relations.filter((row) => ids.has(row.id)) : relations,
    }),
    entryIds: entries.map(({ id }) => id),
    phaseIds: phases.map(({ id }) => id),
  };
}
