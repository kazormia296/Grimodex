export interface RelationPathRow {
  readonly id: string;
  readonly fromCodexId: string;
  readonly toCodexId: string;
  readonly directionality: "directed" | "symmetric";
}

export interface RelationPathHop {
  readonly fromId: string;
  readonly toId: string;
  /** この向きで通れる関係を ID 順に並べる。reversed は関係の from→to と逆にたどる場合。 */
  readonly relations: readonly {
    readonly relationId: string;
    readonly reversed: boolean;
  }[];
}

export interface RelationPath {
  readonly entryIds: readonly string[];
  readonly hops: readonly RelationPathHop[];
}

export interface RelationPathSearchInput {
  readonly relations: readonly RelationPathRow[];
  readonly allowedEntryIds: ReadonlySet<string>;
  readonly startId: string;
  readonly endId: string;
  readonly direction: "ignore" | "follow";
  readonly maxHops: number;
  readonly maxPaths: number;
  readonly maxExpansions: number;
}

export type RelationPathSearchResult =
  | { readonly kind: "endpoint_unavailable" }
  | {
      readonly kind: "searched";
      readonly paths: readonly RelationPath[];
      readonly pathLimitReached: boolean;
      readonly expansionLimitReached: boolean;
    };

function compareIds(a: string, b: string) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function buildGraph({
  relations,
  allowedEntryIds,
  direction,
}: RelationPathSearchInput) {
  type Relation = RelationPathHop["relations"][number];
  const groups = new Map<string, Map<string, Relation[]>>();
  const incoming = new Map<string, string[]>();

  function add(
    fromId: string,
    toId: string,
    relationId: string,
    reversed: boolean,
  ) {
    const neighbors = groups.get(fromId) ?? new Map<string, Relation[]>();
    groups.set(fromId, neighbors);
    const parallel = neighbors.get(toId) ?? [];
    if (!parallel.length) {
      neighbors.set(toId, parallel);
      const sources = incoming.get(toId) ?? [];
      sources.push(fromId);
      incoming.set(toId, sources);
    }
    parallel.push({ relationId, reversed });
  }

  const seen = new Set<string>();
  for (const {
    id,
    fromCodexId: from,
    toCodexId: to,
    directionality,
  } of relations) {
    if (!allowedEntryIds.has(from) || !allowedEntryIds.has(to)) continue;
    if (from === to || seen.has(id)) continue;
    seen.add(id);
    add(from, to, id, false);
    if (direction === "ignore" || directionality === "symmetric")
      add(to, from, id, true);
  }

  const outgoing = new Map<string, RelationPathHop[]>();
  for (const [fromId, neighbors] of groups) {
    const hops: RelationPathHop[] = [];
    for (const [toId, parallel] of neighbors) {
      parallel.sort((a, b) => compareIds(a.relationId, b.relationId));
      hops.push({ fromId, toId, relations: parallel });
    }
    outgoing.set(
      fromId,
      hops.sort((a, b) => compareIds(a.toId, b.toId)),
    );
  }
  return { outgoing, incoming };
}

// 終点から逆向きに幅優先でたどり、各点から必要な段数の下限を求める。
function distancesToEnd(incoming: Map<string, string[]>, endId: string) {
  const distances = new Map([[endId, 0]]);
  const queue = [endId];
  for (const id of queue) {
    const distance = distances.get(id)! + 1;
    for (const source of incoming.get(id) ?? []) {
      if (distances.has(source)) continue;
      distances.set(source, distance);
      queue.push(source);
    }
  }
  return distances;
}

export function findRelationPaths(
  input: RelationPathSearchInput,
): RelationPathSearchResult {
  const { startId, endId, allowedEntryIds, maxHops, maxPaths, maxExpansions } =
    input;
  for (const limit of [maxHops, maxPaths, maxExpansions]) {
    if (!Number.isInteger(limit) || limit < 1)
      throw new RangeError("Expected a positive integer");
  }
  if (!allowedEntryIds.has(startId) || !allowedEntryIds.has(endId)) {
    return { kind: "endpoint_unavailable" };
  }

  const paths: RelationPath[] = [];
  const result = {
    kind: "searched" as const,
    paths,
    pathLimitReached: false,
    expansionLimitReached: false,
  };
  if (startId === endId) return result;

  const { outgoing, incoming } = buildGraph(input);
  const distances = distancesToEnd(incoming, endId);
  if (!distances.has(startId)) return result;

  type Candidates = { reachable: RelationPathHop[]; tooFar: string[] };
  const byRemaining: Map<string, Candidates>[] = [];
  let expansions = 0;
  for (let length = 1; length <= maxHops; length++) {
    let mayBeLonger = false;
    // 各段の次の候補だけを保持し、訪問集合の挿入順を現在の項目列として使う。
    const visited = new Set([startId]);
    const hops: RelationPathHop[] = [];

    function candidatesFrom(id: string) {
      const remaining = length - hops.length - 1;
      const cache = (byRemaining[remaining] ??= new Map<string, Candidates>());
      let candidates = cache.get(id);
      if (!candidates) {
        candidates = { reachable: [], tooFar: [] };
        for (const hop of outgoing.get(id)!) {
          const distance = distances.get(hop.toId);
          if (distance === undefined) continue;
          if (distance <= remaining) candidates.reachable.push(hop);
          else candidates.tooFar.push(hop.toId);
        }
        cache.set(id, candidates);
      }
      // 距離は共通だが、既訪問かどうかはここまでの道ごとに異なる。
      if (!mayBeLonger && candidates.tooFar.some((toId) => !visited.has(toId)))
        mayBeLonger = true;
      return candidates.reachable.values();
    }

    const stack = [candidatesFrom(startId)];
    while (stack.length) {
      const next = stack[stack.length - 1].next();
      if (next.done) {
        stack.pop();
        const last = hops.pop();
        if (last) visited.delete(last.toId);
        continue;
      }

      const hop = next.value;
      const { toId } = hop;
      const remaining = length - hops.length - 1;
      if (toId === endId) {
        if (remaining !== 0) continue;
      } else if (visited.has(toId)) continue;

      if (expansions === maxExpansions)
        return { ...result, expansionLimitReached: true };
      expansions++;
      if (toId === endId) {
        if (paths.length === maxPaths)
          return { ...result, pathLimitReached: true };
        paths.push({ entryIds: [...visited, endId], hops: [...hops, hop] });
      } else {
        visited.add(toId);
        hops.push(hop);
        stack.push(candidatesFrom(toId));
      }
    }
    if (!mayBeLonger) break;
  }
  return result;
}
