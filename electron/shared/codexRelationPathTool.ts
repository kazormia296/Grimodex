import {
  findRelationPaths,
  type RelationPathRow,
} from "./codexRelationPaths.js";

const MAX_ID_LENGTH = 256;
// 仮の探索上限。合成データで時間を測って決める。
const SEARCH_LIMITS = { maxHops: 6, maxPaths: 20, maxExpansions: 10_000 };

export interface RelationPathToolRow extends RelationPathRow {
  readonly label: string | null;
  readonly inverseLabel: string | null;
}

export interface RelationPathToolInput {
  readonly args: { readonly startId: unknown; readonly endId: unknown };
  readonly relations: readonly RelationPathToolRow[];
  readonly allowedEntryIds: ReadonlySet<string>;
  readonly names: ReadonlyMap<string, string>;
}

interface RelationPathToolHop {
  readonly fromName: string;
  readonly toName: string;
  readonly relations: readonly {
    readonly label: string | null;
    readonly reversed: boolean;
  }[];
}

export type RelationPathToolResult =
  | { readonly kind: "invalid_args" }
  | { readonly kind: "not_found" }
  | { readonly kind: "no_path" }
  | {
      readonly kind: "paths";
      readonly paths: readonly (readonly RelationPathToolHop[])[];
      /** 露出記録用。返した道を順にたどった最初の出現順。 */
      readonly entryIds: readonly string[];
      readonly pathLimitReached: boolean;
      readonly expansionLimitReached: boolean;
    };

function isValidId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_ID_LENGTH &&
    value.trim().length > 0
  );
}

export function runRelationPathTool({
  args: { startId, endId },
  relations,
  allowedEntryIds,
  names,
}: RelationPathToolInput): RelationPathToolResult {
  if (!isValidId(startId) || !isValidId(endId)) return { kind: "invalid_args" };

  const searchableIds = new Set(
    [...allowedEntryIds].filter((id) => names.has(id)),
  );
  if (!searchableIds.has(startId) || !searchableIds.has(endId)) {
    return { kind: "not_found" };
  }

  const rowsById = new Map<string, RelationPathToolRow>();
  for (const row of relations) {
    const { fromCodexId, toCodexId, id } = row;
    if (
      fromCodexId !== toCodexId &&
      searchableIds.has(fromCodexId) &&
      searchableIds.has(toCodexId) &&
      !rowsById.has(id)
    ) {
      rowsById.set(id, row);
    }
  }

  const result = findRelationPaths({
    ...SEARCH_LIMITS,
    relations: [...rowsById.values()],
    allowedEntryIds: searchableIds,
    startId,
    endId,
    direction: "ignore",
  });
  if (result.kind === "endpoint_unavailable") return { kind: "not_found" };
  if (!result.paths.length) return { kind: "no_path" };

  const entryIds = new Set<string>();
  const paths = result.paths.map((path) => {
    for (const id of path.entryIds) entryIds.add(id);
    return path.hops.map(({ fromId, toId, relations }) => ({
      fromName: names.get(fromId)!,
      toName: names.get(toId)!,
      relations: relations.map(({ relationId, reversed }) => {
        const { label, inverseLabel } = rowsById.get(relationId)!;
        return { label: reversed ? inverseLabel : label, reversed };
      }),
    }));
  });
  return {
    kind: "paths",
    paths,
    entryIds: [...entryIds],
    pathLimitReached: result.pathLimitReached,
    expansionLimitReached: result.expansionLimitReached,
  };
}
