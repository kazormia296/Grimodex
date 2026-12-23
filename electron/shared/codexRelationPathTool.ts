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
  /** 呼び手が hidden と suppress の両方を除いた集合を渡す。 */
  readonly allowedEntryIds: ReadonlySet<string>;
  readonly names: ReadonlyMap<string, string>;
}

interface RelationPathToolHop {
  readonly fromName: string;
  readonly toName: string;
  readonly relations: readonly {
    /** 保存行の to は from の〈表の名前〉。 */
    readonly label: string | null;
    /** 保存行の from は to の〈裏の名前〉。 */
    readonly inverseLabel: string | null;
    /** 保存行の from → to に対する段の向き。対称なら常に symmetric。 */
    readonly direction: "forward" | "reverse" | "symmetric";
  }[];
}

/** この戻り値は core の材料に限る。`entryIds` と `inverseLabel` を AI に渡すかは未決で、欄があることは渡してよい根拠にならない。 */
export type RelationPathToolResult =
  | { readonly kind: "invalid_args" }
  | { readonly kind: "not_found" }
  /** 両端が同じか、除外後に両端がつながっていない。 */
  | { readonly kind: "no_path"; readonly maxHops: number }
  /** 除外後もつながっているが、maxHops 段以内に通れる道がない。 */
  | { readonly kind: "no_path_within_limit"; readonly maxHops: number }
  | {
      readonly kind: "paths";
      readonly maxHops: number;
      readonly paths: readonly {
        /** 露出記録用。両端を含む道の順。 */
        readonly entryIds: readonly string[];
        readonly hops: readonly RelationPathToolHop[];
      }[];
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

  const searchableRows = [...rowsById.values()];
  const result = findRelationPaths({
    ...SEARCH_LIMITS,
    relations: searchableRows,
    allowedEntryIds: searchableIds,
    startId,
    endId,
    direction: "ignore",
  });
  if (result.kind === "endpoint_unavailable") return { kind: "not_found" };
  const { maxHops } = SEARCH_LIMITS;
  if (!result.paths.length) {
    return startId !== endId && areConnected(searchableRows, startId, endId)
      ? { kind: "no_path_within_limit", maxHops }
      : { kind: "no_path", maxHops };
  }

  const entryIds = new Set<string>();
  const paths = result.paths.map((path) => {
    for (const id of path.entryIds) entryIds.add(id);
    const hops = path.hops.map<RelationPathToolHop>(
      ({ fromId, toId, relations }) => ({
        fromName: names.get(fromId)!,
        toName: names.get(toId)!,
        relations: relations.map(({ relationId, reversed }) => {
          const { label, inverseLabel, directionality } =
            rowsById.get(relationId)!;
          const directed = reversed ? "reverse" : "forward";
          return {
            label,
            inverseLabel,
            direction: directionality === "symmetric" ? "symmetric" : directed,
          };
        }),
      }),
    );
    return { entryIds: path.entryIds, hops };
  });
  return {
    kind: "paths",
    maxHops,
    paths,
    entryIds: [...entryIds],
    pathLimitReached: result.pathLimitReached,
    expansionLimitReached: result.expansionLimitReached,
  };
}
