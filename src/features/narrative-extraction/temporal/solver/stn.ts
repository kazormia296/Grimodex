import type { CompiledDifferenceConstraint } from "./compileConstraints";
import { findNegativeCycleStart } from "./negativeCycleStart";

const INF = Number.POSITIVE_INFINITY;

export interface StnEdge {
  readonly from: number;
  readonly to: number;
  readonly weight: number;
  readonly constraintId: string;
}

export interface StnGraph {
  readonly variableKeys: readonly string[];
  readonly indexOf: ReadonlyMap<string, number>;
  readonly edges: readonly StnEdge[];
  /** 矛盾が無ければ null。矛盾がある時は、取り出した負の閉路の辺。 */
  readonly negativeCycle: readonly StnEdge[] | null;
}

export function buildStnGraph(
  variableKeys: readonly string[],
  differences: readonly CompiledDifferenceConstraint[],
): StnGraph {
  const keys = [...variableKeys].sort((a, b) => a.localeCompare(b));
  const indexOf = new Map(keys.map((key, i) => [key, i]));
  const n = keys.length;
  const edges: StnEdge[] = [];

  for (const diff of differences) {
    const from = indexOf.get(diff.fromKey);
    const to = indexOf.get(diff.toKey);
    if (from === undefined || to === undefined) continue;
    edges.push({
      from,
      to,
      weight: diff.weight,
      constraintId: diff.sourceConstraintId,
    });
  }

  const start = findNegativeCycleStart(n, edges);
  return {
    variableKeys: keys,
    indexOf,
    edges,
    negativeCycle:
      start === null ? null : extractNegativeCycle(n, edges, start),
  };
}

function extractNegativeCycle(
  n: number,
  edges: readonly StnEdge[],
  start: number,
): StnEdge[] {
  // Bellman-Ford parent tracking on edges that participate in shortest paths
  const parent: (StnEdge | null)[] = Array.from({ length: n }, () => null);
  const d = Array.from({ length: n }, () => INF);
  d[start] = 0;
  let updated = start;
  for (let iter = 0; iter < n; iter++) {
    for (const edge of edges) {
      if (d[edge.from]! + edge.weight < d[edge.to]!) {
        d[edge.to] = d[edge.from]! + edge.weight;
        parent[edge.to] = edge;
        updated = edge.to;
      }
    }
  }
  // Walk back n steps to enter the cycle, then collect until repeat
  let x = updated;
  for (let i = 0; i < n; i++) {
    const edge = parent[x];
    if (!edge) break;
    x = edge.from;
  }
  const cycle: StnEdge[] = [];
  const seen = new Set<number>();
  let cur = x;
  while (!seen.has(cur)) {
    seen.add(cur);
    const edge = parent[cur];
    if (!edge) break;
    cycle.push(edge);
    cur = edge.from;
    if (cur === x && cycle.length > 0) break;
  }
  // Prefer edges that explain negative diagonal if cycle empty
  if (cycle.length === 0) {
    const dist = shortestPathTable(n, edges);
    return edges.filter(
      (edge) =>
        dist[edge.from]![edge.to]! <= edge.weight &&
        dist[edge.to]![edge.to]! < 0,
    );
  }
  return cycle.reverse();
}

function shortestPathTable(n: number, edges: readonly StnEdge[]): number[][] {
  const dist: number[][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => INF),
  );
  for (let i = 0; i < n; i++) dist[i]![i] = 0;
  for (const edge of edges) {
    dist[edge.from]![edge.to] = Math.min(
      dist[edge.from]![edge.to]!,
      edge.weight,
    );
  }
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const via = dist[i]![k]! + dist[k]![j]!;
        if (via < dist[i]![j]!) dist[i]![j] = via;
      }
    }
  }
  return dist;
}
