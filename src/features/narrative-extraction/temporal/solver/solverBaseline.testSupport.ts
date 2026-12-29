/**
 * 前後関係の計算の、全点対の最短路を作っていた時の実装の写し。
 * 新しい実装と同じ結果を返すことを確かめる基準なので、書き換えない。
 */
import type { TemporalConstraint } from "../constraints";
import type { TemporalConstraintGraph } from "../graph";
import type { TemporalNode, TemporalNodeId } from "../nodes";
import {
  isExactDomain,
  type ResolvedTemporalNode,
  type TemporalSolverResult,
  type TemporalVariableDomain,
} from "../resolution";
import { calendarConstraintPass } from "./calendarConstraintPass";
import {
  compileConstraints,
  type CompiledAbsoluteBound,
  type CompiledDifferenceConstraint,
  type StnVariable,
} from "./compileConstraints";
import { explainNegativeCycle } from "./explainConflict";
import type { SolveTemporalGraphOptions } from "./solveTemporalGraph";

const INF = Number.POSITIVE_INFINITY;

interface StnEdge {
  readonly from: number;
  readonly to: number;
  readonly weight: number;
  readonly constraintId: string;
}

interface StnGraph {
  readonly variableKeys: readonly string[];
  readonly indexOf: ReadonlyMap<string, number>;
  readonly edges: readonly StnEdge[];
  /** All-pairs shortest paths; null if inconsistent */
  readonly distances: number[][] | null;
  readonly negativeCycle: readonly StnEdge[] | null;
}

export function baselineBuildStnGraph(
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

  // Floyd-Warshall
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

  const next: (number | null)[][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => null),
  );
  for (const edge of edges) {
    if (next[edge.from]![edge.to] === null) {
      next[edge.from]![edge.to] = edge.to;
    }
  }
  for (let i = 0; i < n; i++) next[i]![i] = i;

  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const via = dist[i]![k]! + dist[k]![j]!;
        if (via < dist[i]![j]!) {
          dist[i]![j] = via;
          next[i]![j] = next[i]![k]!;
        }
      }
    }
  }

  let cycleNode: number | null = null;
  for (let i = 0; i < n; i++) {
    if (dist[i]![i]! < 0) {
      cycleNode = i;
      break;
    }
  }

  if (cycleNode === null) {
    return {
      variableKeys: keys,
      indexOf,
      edges,
      distances: dist,
      negativeCycle: null,
    };
  }

  // Reconstruct a negative cycle involving cycleNode using predecessor edges.
  const cycle = extractNegativeCycle(keys, edges, dist, cycleNode);
  return {
    variableKeys: keys,
    indexOf,
    edges,
    distances: null,
    negativeCycle: cycle,
  };
}

function extractNegativeCycle(
  keys: readonly string[],
  edges: readonly StnEdge[],
  dist: number[][],
  start: number,
): StnEdge[] {
  const n = keys.length;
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
    return edges.filter(
      (edge) =>
        dist[edge.from]![edge.to]! <= edge.weight &&
        dist[edge.to]![edge.to]! < 0,
    );
  }
  return cycle.reverse();
}

interface PropagateInput {
  readonly variables: readonly StnVariable[];
  readonly differences: readonly CompiledDifferenceConstraint[];
  readonly absolutes: readonly CompiledAbsoluteBound[];
}

type PropagateResult =
  | {
      readonly ok: true;
      readonly domains: ReadonlyMap<string, TemporalVariableDomain>;
      readonly graph: StnGraph;
      readonly emptyDomainKeys: readonly string[];
    }
  | {
      readonly ok: false;
      readonly graph: StnGraph;
      readonly domains: ReadonlyMap<string, TemporalVariableDomain>;
      readonly emptyDomainKeys: readonly string[];
      readonly conflictingConstraintIds: readonly string[];
    };

function intersect(
  a: TemporalVariableDomain,
  b: TemporalVariableDomain,
): TemporalVariableDomain | "empty" {
  const earliest =
    a.earliest === null
      ? b.earliest
      : b.earliest === null
        ? a.earliest
        : Math.max(a.earliest, b.earliest);
  const latest =
    a.latest === null
      ? b.latest
      : b.latest === null
        ? a.latest
        : Math.min(a.latest, b.latest);
  if (earliest !== null && latest !== null && earliest > latest) return "empty";
  return { earliest, latest };
}

/**
 * Bound propagation for difference constraints x - y <= c:
 *   latest[x] = min(latest[x], latest[y] + c)
 *   earliest[y] = max(earliest[y], earliest[x] - c)
 */
export function baselinePropagateDomains(
  input: PropagateInput,
): PropagateResult {
  const graph = baselineBuildStnGraph(
    input.variables.map((v) => v.key),
    input.differences,
  );

  const domains = new Map<string, TemporalVariableDomain>();
  for (const variable of input.variables) {
    domains.set(variable.key, { earliest: null, latest: null });
  }

  const absByKey = new Map<string, string[]>();
  for (const abs of [...input.absolutes].sort((a, b) =>
    a.variableKey.localeCompare(b.variableKey),
  )) {
    const list = absByKey.get(abs.variableKey) ?? [];
    list.push(abs.sourceConstraintId);
    absByKey.set(abs.variableKey, list);
    const current = domains.get(abs.variableKey) ?? {
      earliest: null,
      latest: null,
    };
    const next = intersect(current, {
      earliest: abs.earliest,
      latest: abs.latest,
    });
    if (next === "empty") {
      return {
        ok: false,
        graph,
        domains,
        emptyDomainKeys: [abs.variableKey],
        conflictingConstraintIds: [
          ...new Set([
            ...(absByKey.get(abs.variableKey) ?? []),
            abs.sourceConstraintId,
          ]),
        ].sort((a, b) => a.localeCompare(b)),
      };
    }
    domains.set(abs.variableKey, next);
  }

  if (graph.distances === null) {
    return {
      ok: false,
      graph,
      domains,
      emptyDomainKeys: [],
      conflictingConstraintIds: [
        ...new Set(graph.negativeCycle?.map((e) => e.constraintId) ?? []),
      ].sort((a, b) => a.localeCompare(b)),
    };
  }

  let changed = true;
  let guard = 0;
  const maxIter = Math.max(
    64,
    input.variables.length * input.variables.length + 8,
  );
  while (changed && guard++ < maxIter) {
    changed = false;
    for (const diff of input.differences) {
      const x = domains.get(diff.toKey);
      const y = domains.get(diff.fromKey);
      if (!x || !y) continue;

      // x - y <= c
      let nextX = x;
      let nextY = y;
      if (y.latest !== null) {
        const cand: TemporalVariableDomain = {
          earliest: x.earliest,
          latest:
            x.latest === null
              ? y.latest + diff.weight
              : Math.min(x.latest, y.latest + diff.weight),
        };
        const merged = intersect(x, cand);
        if (merged === "empty") {
          return {
            ok: false,
            graph,
            domains,
            emptyDomainKeys: [diff.toKey],
            conflictingConstraintIds: [diff.sourceConstraintId],
          };
        }
        if (merged.earliest !== x.earliest || merged.latest !== x.latest) {
          nextX = merged;
          changed = true;
        }
      }
      if (x.earliest !== null) {
        const cand: TemporalVariableDomain = {
          earliest:
            y.earliest === null
              ? x.earliest - diff.weight
              : Math.max(y.earliest, x.earliest - diff.weight),
          latest: y.latest,
        };
        const merged = intersect(y, cand);
        if (merged === "empty") {
          return {
            ok: false,
            graph,
            domains,
            emptyDomainKeys: [diff.fromKey],
            conflictingConstraintIds: [diff.sourceConstraintId],
          };
        }
        if (merged.earliest !== y.earliest || merged.latest !== y.latest) {
          nextY = merged;
          changed = true;
        }
      }
      domains.set(diff.toKey, nextX);
      domains.set(diff.fromKey, nextY);
    }
  }

  return { ok: true, domains, graph, emptyDomainKeys: [] };
}

const DEFAULT_MAX_CONFLICT_ITERATIONS = 8;
const MAX_CONFLICT_SOLVE_RETRIES = 16;

function weekLengthFromGraph(graph: TemporalConstraintGraph): number | null {
  const names = graph.calendar?.weekdayNames;
  if (!names || names.length === 0) return null;
  return names.length;
}

function buildResolution(
  nodes: readonly TemporalNode[],
  domains: ReadonlyMap<
    string,
    { earliest: number | null; latest: number | null }
  >,
  derivationByNode: ReadonlyMap<TemporalNodeId, string[]>,
  conflicting: ReadonlySet<TemporalNodeId>,
  symbolic: ReadonlySet<TemporalNodeId>,
): ResolvedTemporalNode[] {
  return [...nodes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((node) => {
      if (conflicting.has(node.id)) {
        return {
          nodeId: node.id,
          resolution: "contradictory" as const,
          actualStart: { earliest: null, latest: null },
          actualEnd: null,
          duration: null,
          uncertaintyReason: ["conflict"],
          derivationConstraintIds: derivationByNode.get(node.id) ?? [],
        };
      }
      if (symbolic.has(node.id)) {
        return {
          nodeId: node.id,
          resolution: "symbolic" as const,
          actualStart: { earliest: null, latest: null },
          actualEnd: null,
          duration: null,
          uncertaintyReason: ["symbolic-constraint"],
          derivationConstraintIds: derivationByNode.get(node.id) ?? [],
        };
      }
      const start = domains.get(`${node.id}#start`) ?? {
        earliest: null,
        latest: null,
      };
      const end = domains.get(`${node.id}#end`) ?? {
        earliest: null,
        latest: null,
      };
      const hasAny =
        start.earliest !== null ||
        start.latest !== null ||
        end.earliest !== null ||
        end.latest !== null;
      let resolution: ResolvedTemporalNode["resolution"] = "ordered-only";
      if (!hasAny) resolution = "ordered-only";
      else if (
        isExactDomain(start) &&
        (node.shape === "point" || isExactDomain(end))
      ) {
        resolution = "exact";
      } else if (start.earliest !== null || start.latest !== null) {
        resolution = "bounded";
      }

      const duration =
        start.earliest !== null &&
        end.latest !== null &&
        start.latest !== null &&
        end.earliest !== null
          ? {
              earliest: end.earliest - start.latest,
              latest: end.latest - start.earliest,
            }
          : null;

      return {
        nodeId: node.id,
        resolution,
        actualStart: start,
        actualEnd: node.shape === "point" ? null : end,
        duration,
        uncertaintyReason:
          resolution === "bounded" ? ["non-unique-start-or-end"] : [],
        derivationConstraintIds: derivationByNode.get(node.id) ?? [],
      };
    });
}

function derivationMap(
  constraints: readonly TemporalConstraint[],
): Map<TemporalNodeId, string[]> {
  const map = new Map<TemporalNodeId, string[]>();
  const add = (nodeId: TemporalNodeId, id: string) => {
    const list = map.get(nodeId) ?? [];
    list.push(id);
    map.set(nodeId, list);
  };
  for (const c of constraints) {
    switch (c.kind) {
      case "absolute-window":
      case "duration":
      case "symbolic":
        add(c.nodeId, c.id);
        break;
      case "relative-offset":
        add(c.left.nodeId, c.id);
        add(c.right.nodeId, c.id);
        break;
      case "interval-relation":
        add(c.leftNodeId, c.id);
        add(c.rightNodeId, c.id);
        break;
    }
  }
  for (const [k, v] of map) {
    map.set(
      k,
      [...new Set(v)].sort((a, b) => a.localeCompare(b)),
    );
  }
  return map;
}

function solveOnce(
  graph: TemporalConstraintGraph,
  includeSoft: boolean,
  weekLengthDays: number | null,
  priorityConstraintIds: readonly string[] = [],
): {
  resolutions: ResolvedTemporalNode[];
  conflicts: TemporalSolverResult["conflicts"];
  graph: ReturnType<typeof baselinePropagateDomains>["graph"];
  ok: boolean;
} {
  const pass = calendarConstraintPass(
    graph.constraints,
    graph.calendar,
    new Map(),
  );
  const compiled = compileConstraints(graph.nodes, pass.expanded, {
    weekLengthDays,
    includeSoft,
    priorityConstraintIds,
  });
  const propagated = baselinePropagateDomains({
    variables: compiled.variables,
    differences: compiled.differences,
    absolutes: compiled.absolutes,
  });

  const symbolic = new Set<TemporalNodeId>();
  for (const c of graph.constraints) {
    if (c.kind === "symbolic") symbolic.add(c.nodeId);
  }

  const derivations = derivationMap(graph.constraints);
  if (!propagated.ok) {
    const cycleConflict = explainNegativeCycle(propagated.graph);
    const emptyKeys = propagated.emptyDomainKeys;
    const nodeIdsFromEmpty = emptyKeys
      .map((key) => key.slice(0, key.lastIndexOf("#")) as TemporalNodeId)
      .filter(Boolean);
    const conflict =
      cycleConflict ??
      ({
        conflictId: "conflict:empty-domain",
        constraintIds: propagated.conflictingConstraintIds,
        nodeIds: [...new Set(nodeIdsFromEmpty)].sort((a, b) =>
          a.localeCompare(b),
        ),
        explanation: `Incompatible temporal domains for: ${emptyKeys.join(", ") || propagated.conflictingConstraintIds.join(", ")}`,
        cycle: [],
      } as const);
    // Attach related absolute/relative ids when only one id known
    const allConflictIds = [
      ...new Set([
        ...conflict.constraintIds,
        ...propagated.conflictingConstraintIds,
        ...compiled.absolutes.map((a) => a.sourceConstraintId),
        ...compiled.differences.map((d) => d.sourceConstraintId),
      ]),
    ]
      .filter((id) =>
        graph.constraints.some(
          (c) =>
            c.id === id &&
            (conflict.nodeIds.length === 0 ||
              involvesNode(c, conflict.nodeIds)),
        ),
      )
      .sort((a, b) => a.localeCompare(b));
    const enriched = {
      ...conflict,
      constraintIds:
        allConflictIds.length > 0 ? allConflictIds : conflict.constraintIds,
      nodeIds:
        conflict.nodeIds.length > 0
          ? conflict.nodeIds
          : (graph.nodes.map((n) => n.id) as TemporalNodeId[]),
    };
    const conflicting = new Set<TemporalNodeId>(enriched.nodeIds);
    return {
      ok: false,
      graph: propagated.graph,
      conflicts: [enriched],
      resolutions: buildResolution(
        graph.nodes,
        propagated.domains,
        derivations,
        conflicting,
        symbolic,
      ),
    };
  }

  return {
    ok: true,
    graph: propagated.graph,
    conflicts: [],
    resolutions: buildResolution(
      graph.nodes,
      propagated.domains,
      derivations,
      new Set(),
      symbolic,
    ),
  };
}

function involvesNode(
  constraint: TemporalConstraint,
  nodeIds: readonly TemporalNodeId[],
): boolean {
  const set = new Set(nodeIds);
  switch (constraint.kind) {
    case "absolute-window":
    case "duration":
    case "symbolic":
      return set.has(constraint.nodeId);
    case "relative-offset":
      return (
        set.has(constraint.left.nodeId) || set.has(constraint.right.nodeId)
      );
    case "interval-relation":
      return set.has(constraint.leftNodeId) || set.has(constraint.rightNodeId);
  }
}

function constraintNodeIds(constraint: TemporalConstraint): TemporalNodeId[] {
  switch (constraint.kind) {
    case "absolute-window":
    case "duration":
    case "symbolic":
      return [constraint.nodeId];
    case "relative-offset":
      return [constraint.left.nodeId, constraint.right.nodeId];
    case "interval-relation":
      return [constraint.leftNodeId, constraint.rightNodeId];
  }
}

function conflictComponents(
  constraints: readonly TemporalConstraint[],
): TemporalConstraint[][] {
  const parent = new Map<TemporalNodeId, TemporalNodeId>();
  const root = (id: TemporalNodeId): TemporalNodeId => {
    const current = parent.get(id);
    if (!current) {
      parent.set(id, id);
      return id;
    }
    if (current === id) return id;
    const top = root(current);
    parent.set(id, top);
    return top;
  };
  for (const constraint of constraints) {
    const [first, ...rest] = constraintNodeIds(constraint);
    if (!first) continue;
    for (const id of rest) {
      const firstRoot = root(first);
      const idRoot = root(id);
      if (firstRoot !== idRoot) parent.set(idRoot, firstRoot);
    }
    root(first);
  }
  const groups = new Map<TemporalNodeId, TemporalConstraint[]>();
  for (const constraint of constraints) {
    const id = constraintNodeIds(constraint)[0];
    if (!id) continue;
    const key = root(id);
    const group = groups.get(key) ?? [];
    group.push(constraint);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * Deterministic Temporal Constraint Solver.
 * hardResolution uses hard constraints only; suggestedResolution adds soft.
 */
export function baselineSolveTemporalGraph(
  graph: TemporalConstraintGraph,
  options: SolveTemporalGraphOptions = {},
): TemporalSolverResult {
  const weekLengthDays =
    options.weekLengthDays !== undefined
      ? options.weekLengthDays
      : weekLengthFromGraph(graph);

  const hard = solveOnce(graph, false, weekLengthDays);
  const extractionConstraints = graph.constraints.filter(
    (constraint) => constraint.strictness === "hard",
  );
  const requestedIterations = options.maxConflictIterations;
  const maxIterations = Number.isFinite(requestedIterations)
    ? Math.max(1, Math.floor(requestedIterations!))
    : DEFAULT_MAX_CONFLICT_ITERATIONS;
  const touched = new Set(options.recentlyTouchedConstraintIds ?? []);
  const components = conflictComponents(extractionConstraints);
  const baseConflict = hard.conflicts[0];
  components.sort((a, b) => {
    const aBase = Boolean(
      baseConflict &&
      a.some((c) => baseConflict.nodeIds.some((id) => involvesNode(c, [id]))),
    );
    const bBase = Boolean(
      baseConflict &&
      b.some((c) => baseConflict.nodeIds.some((id) => involvesNode(c, [id]))),
    );
    const aTouched = a.some((constraint) => touched.has(constraint.id));
    const bTouched = b.some((constraint) => touched.has(constraint.id));
    return Number(bTouched) - Number(aTouched) || Number(bBase) - Number(aBase);
  });

  const conflicts: TemporalSolverResult["conflicts"][number][] = [];
  let solveRetries = 0;
  let hasMoreConflicts = false;
  // 全体が解けるなら食い違いは無いので、まとまりごとの解き直しはしない。
  for (const component of hard.ok ? [] : components) {
    const componentIsTouched = component.some((constraint) =>
      touched.has(constraint.id),
    );
    let remaining = component;
    while (remaining.length > 0) {
      // 解き直しはこのまとまりの node だけで足りる（全 node を渡すと node の数に比例して遅くなる）。
      const nodeIds = new Set(remaining.flatMap(constraintNodeIds));
      const candidate = solveOnce(
        {
          ...graph,
          nodes: graph.nodes.filter((node) => nodeIds.has(node.id)),
          constraints: remaining,
        },
        false,
        weekLengthDays,
      );
      if (candidate.ok) break;
      const conflict = candidate.conflicts[0]!;
      const ids = new Set(conflict.constraintIds);
      const reduced = remaining.filter((constraint) => !ids.has(constraint.id));
      if (reduced.length === remaining.length) break;
      if (
        solveRetries >= MAX_CONFLICT_SOLVE_RETRIES ||
        (conflicts.length >= maxIterations && !componentIsTouched)
      ) {
        hasMoreConflicts = true;
        break;
      }
      conflicts.push(conflict);
      remaining = reduced;
      solveRetries += 1;
    }
    if (hasMoreConflicts) break;
  }
  hasMoreConflicts ||= conflicts.length > maxIterations;
  const orderedConflicts = [...conflicts].sort(
    (a, b) =>
      Number(b.constraintIds.some((id) => touched.has(id))) -
      Number(a.constraintIds.some((id) => touched.has(id))),
  );
  const uniqueIds = new Map<string, number>();
  const uniqueConflicts = orderedConflicts
    .slice(0, maxIterations)
    .map((conflict) => {
      const count = uniqueIds.get(conflict.conflictId) ?? 0;
      uniqueIds.set(conflict.conflictId, count + 1);
      return count === 0
        ? conflict
        : { ...conflict, conflictId: `${conflict.conflictId}:${count + 1}` };
    });
  const soft = solveOnce(graph, true, weekLengthDays);

  const softIds = graph.constraints
    .filter((c) => c.strictness === "soft")
    .map((c) => c.id)
    .sort((a, b) => a.localeCompare(b));

  const violatedSoftConstraintIds =
    !soft.ok && hard.ok
      ? softIds
      : softIds.filter((id) => {
          // Soft violated if hard ok but suggested marks nodes contradictory for that constraint
          return soft.conflicts.some((c) => c.constraintIds.includes(id));
        });

  return {
    hardResolution: hard.resolutions,
    suggestedResolution: soft.resolutions,
    violatedSoftConstraintIds,
    conflicts: uniqueConflicts,
    hasMoreConflicts,
  };
}
