import {
  findRelationPaths,
  type RelationPath,
  type RelationPathRow,
} from "../../../../electron/shared/codexRelationPaths";

export const SEARCH_LIMITS = {
  maxHops: 6,
  maxPaths: 20,
  maxExpansions: 10_000,
} as const;

export interface SearchConnectionsInput {
  readonly relations: readonly RelationPathRow[];
  readonly entries: readonly {
    readonly id: string;
    readonly projectId: string;
  }[];
  readonly projectId: string;
  readonly startId: string;
  readonly endId: string;
}

export type SearchConnectionsResult =
  | { readonly kind: "endpoint_unavailable" }
  | {
      readonly kind: "cutoff_expansions";
      readonly paths: readonly RelationPath[];
    }
  | {
      readonly kind: "cutoff_paths";
      readonly paths: readonly RelationPath[];
    }
  | { readonly kind: "list"; readonly paths: readonly RelationPath[] }
  | { readonly kind: "no_path_within_limit"; readonly maxHops: number }
  | { readonly kind: "not_connected" };

function areConnected(
  rows: readonly RelationPathRow[],
  startId: string,
  endId: string,
): boolean {
  const neighbors = new Map<string, string[]>();
  function add(from: string, to: string) {
    const ids = neighbors.get(from) ?? [];
    ids.push(to);
    neighbors.set(from, ids);
  }
  for (const { fromCodexId, toCodexId } of rows) {
    add(fromCodexId, toCodexId);
    add(toCodexId, fromCodexId);
  }

  const queue = [startId];
  const visited = new Set(queue);
  for (const id of queue) {
    for (const next of neighbors.get(id) ?? []) {
      if (visited.has(next)) continue;
      if (next === endId) return true;
      visited.add(next);
      queue.push(next);
    }
  }
  return false;
}

export function searchConnections({
  relations,
  entries,
  projectId,
  startId,
  endId,
}: SearchConnectionsInput): SearchConnectionsResult {
  const allowedEntryIds = new Set(
    entries
      .filter((entry) => entry.projectId === projectId)
      .map(({ id }) => id),
  );
  const result = findRelationPaths({
    ...SEARCH_LIMITS,
    relations,
    allowedEntryIds,
    startId,
    endId,
    direction: "ignore",
  });
  if (result.kind === "endpoint_unavailable") return result;
  if (result.expansionLimitReached)
    return { kind: "cutoff_expansions", paths: result.paths };
  if (result.pathLimitReached)
    return { kind: "cutoff_paths", paths: result.paths };
  if (result.paths.length) return { kind: "list", paths: result.paths };

  const searchableRelations = relations.filter(
    ({ fromCodexId, toCodexId }) =>
      allowedEntryIds.has(fromCodexId) && allowedEntryIds.has(toCodexId),
  );
  return areConnected(searchableRelations, startId, endId)
    ? { kind: "no_path_within_limit", maxHops: SEARCH_LIMITS.maxHops }
    : { kind: "not_connected" };
}
