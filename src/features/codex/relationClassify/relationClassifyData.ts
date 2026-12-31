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
  const rows = await listCodexRelations(projectId);
  const relations = ids ? rows.filter((row) => ids.has(row.id)) : rows;
  const { entries, phases } = await listCodexContextSnapshot(projectId);
  return {
    ...buildRelationClassifyList({ entries, phases, triedNames, relations }),
    endpoints: new Map(
      ids
        ? relations.map(
            ({ id, fromCodexId, toCodexId, directionality }) =>
              [id, { id, fromCodexId, toCodexId, directionality }] as const,
          )
        : [],
    ),
    entryIds: entries.map(({ id }) => id),
    phaseIds: phases.map(({ id }) => id),
  };
}
