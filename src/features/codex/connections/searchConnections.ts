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

export type ConnectionKind = "character" | "location" | "item" | "lore";
type ConnectionDirection = "forward" | "reverse" | "symmetric";

export interface SearchConnectionsFilter {
  readonly names?: readonly string[];
  readonly categories?: readonly (string | null)[];
  readonly directions?: readonly ConnectionDirection[];
  readonly kinds?: readonly ConnectionKind[];
  readonly evidenceRelationIds?: ReadonlySet<string>;
  readonly evidence?: readonly ("recorded" | "unrecorded")[];
}

export interface SearchConnectionsInput {
  readonly relations: readonly (RelationPathRow & {
    readonly label?: string | null;
    readonly category?: string | null;
  })[];
  readonly entries: readonly {
    readonly id: string;
    readonly projectId: string;
    readonly type?: string;
  }[];
  readonly projectId: string;
  readonly startId: string;
  readonly endId: string;
  readonly filter?: SearchConnectionsFilter;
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
  | { readonly kind: "filter_zero" }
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
  filter = {},
}: SearchConnectionsInput): SearchConnectionsResult {
  const allowedEntryIds = new Set(
    entries
      .filter((entry) => entry.projectId === projectId)
      .map(({ id }) => id),
  );
  const names = filter.names ?? [];
  const directions = filter.directions ?? [];
  const evidence = filter.evidence ?? [];
  const categories = filter.categories ?? [];
  const active = [
    names,
    directions,
    filter.kinds ?? [],
    evidence,
    categories,
  ].some((values) => values.length > 0);
  const forward = !directions.length || directions.includes("forward");
  const reverse = !directions.length || directions.includes("reverse");
  const reverseOnly = !forward && reverse;
  const filteredRelations = relations.flatMap((row) => {
    if (categories.length && !categories.includes(row.category ?? null))
      return [];
    if (
      names.length &&
      (!row.label?.trim() || !names.includes(row.label.trim()))
    )
      return [];
    if (
      evidence.length &&
      !evidence.includes(
        filter.evidenceRelationIds?.has(row.id) ? "recorded" : "unrecorded",
      )
    )
      return [];
    if (row.directionality === "symmetric")
      return directions.length && !directions.includes("symmetric")
        ? []
        : [row];
    if (forward) return [row];
    if (reverse)
      return [
        { ...row, fromCodexId: row.toCodexId, toCodexId: row.fromCodexId },
      ];
    return [];
  });
  const allowedForSearch = new Set(allowedEntryIds);
  if (filter.kinds?.length) {
    const kindById = new Map(entries.map((entry) => [entry.id, entry.type]));
    for (const id of allowedForSearch) {
      if (
        id !== startId &&
        id !== endId &&
        !filter.kinds.includes(kindById.get(id) as ConnectionKind)
      )
        allowedForSearch.delete(id);
    }
  }
  const runSearch = (
    searchRelations: typeof relations,
    allowed: ReadonlySet<string>,
    direction: "ignore" | "follow" = directions.includes("forward") ===
    directions.includes("reverse")
      ? "ignore"
      : "follow",
  ) =>
    findRelationPaths({
      ...SEARCH_LIMITS,
      relations: searchRelations,
      allowedEntryIds: allowed,
      startId,
      endId,
      direction,
    });
  let result = runSearch(
    active ? filteredRelations : relations,
    active ? allowedForSearch : allowedEntryIds,
  );
  if (result.kind === "endpoint_unavailable") return result;
  if (reverseOnly) {
    const originalRows = new Map(relations.map((row) => [row.id, row]));
    result = {
      ...result,
      paths: result.paths.map((path) => ({
        ...path,
        hops: path.hops.map((hop) => ({
          ...hop,
          relations: hop.relations.map(({ relationId }) => ({
            relationId,
            reversed: originalRows.get(relationId)?.toCodexId === hop.fromId,
          })),
        })),
      })),
    };
  }
  if (result.expansionLimitReached)
    return { kind: "cutoff_expansions", paths: result.paths };
  if (result.pathLimitReached)
    return { kind: "cutoff_paths", paths: result.paths };
  if (result.paths.length) return { kind: "list", paths: result.paths };

  const all = active ? runSearch(relations, allowedEntryIds, "ignore") : result;
  if (active && all.kind === "searched" && all.paths.length)
    return { kind: "filter_zero" };
  if (active && all.kind === "searched" && all.expansionLimitReached)
    return { kind: "cutoff_expansions", paths: all.paths };
  const searchableRelations = relations.filter(
    ({ fromCodexId, toCodexId }) =>
      allowedEntryIds.has(fromCodexId) && allowedEntryIds.has(toCodexId),
  );
  return areConnected(searchableRelations, startId, endId)
    ? { kind: "no_path_within_limit", maxHops: SEARCH_LIMITS.maxHops }
    : { kind: "not_connected" };
}
