import type { TemporalConstraintGraph } from "../graph";
import type { TemporalConstraint } from "../constraints";
import type { TemporalNode, TemporalNodeId } from "../nodes";
import type { TemporalSolverResult, ResolvedTemporalNode } from "../resolution";
import { isExactDomain, MINUTES_PER_DAY } from "../resolution";
import { compileConstraints } from "./compileConstraints";
import { explainNegativeCycle } from "./explainConflict";
import { propagateDomains } from "./propagate";
import { calendarConstraintPass } from "./calendarConstraintPass";

export interface SolveTemporalGraphOptions {
  readonly weekLengthDays?: number | null;
  readonly recentlyTouchedConstraintIds?: readonly string[];
  readonly maxConflictIterations?: number;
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
  graph: ReturnType<typeof propagateDomains>["graph"];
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
  const propagated = propagateDomains({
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
export function solveTemporalGraph(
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
  const reportedConstraintIds = new Set<string>();
  let hasMoreConflicts = false;
  // 全体が解けるなら食い違いは無いので、まとまりごとの解き直しはしない。
  for (const component of hard.ok ? [] : components) {
    const componentIsTouched = component.some((constraint) =>
      touched.has(constraint.id),
    );
    let remaining = component;
    let solveRetries = 0;
    while (remaining.length > 0) {
      const touchedNodeIds = new Set(
        remaining
          .filter((constraint) => touched.has(constraint.id))
          .flatMap((constraint) => constraintNodeIds(constraint)),
      );
      const focusedConstraints =
        componentIsTouched && solveRetries === 0
          ? remaining.filter((constraint) =>
              constraintNodeIds(constraint).every((id) =>
                touchedNodeIds.has(id),
              ),
            )
          : [];
      const candidateGraph = (constraints: readonly TemporalConstraint[]) => {
        const nodeIds = new Set(
          constraints.flatMap((constraint) => constraintNodeIds(constraint)),
        );
        return {
          ...graph,
          nodes: graph.nodes.filter((node) => nodeIds.has(node.id)),
          constraints,
        };
      };
      const candidate = solveOnce(
        candidateGraph(
          focusedConstraints.length > 0 ? focusedConstraints : remaining,
        ),
        false,
        weekLengthDays,
        componentIsTouched
          ? component
              .filter((constraint) => touched.has(constraint.id))
              .map((constraint) => constraint.id)
          : [],
      );
      if (candidate.ok) break;
      const conflict = candidate.conflicts[0]!;
      const ids = new Set(conflict.constraintIds);
      const reduced = remaining.filter((constraint) => !ids.has(constraint.id));
      if (reduced.length === remaining.length) break;
      const remainingAbsoluteComponents = conflictComponents(reduced).filter(
        (group) =>
          group.some(
            (constraint) =>
              constraint.kind === "absolute-window" &&
              !conflict.nodeIds.includes(constraint.nodeId),
          ),
      );
      const removedRelativeConstraints = remaining.filter(
        (constraint) =>
          ids.has(constraint.id) && constraint.kind === "relative-offset",
      );
      const removedBridge =
        conflict.cycle.length === 0 &&
        conflict.nodeIds.length === 1 &&
        component.length < 20 &&
        remainingAbsoluteComponents.length > 1 &&
        removedRelativeConstraints.length === 2 &&
        removedRelativeConstraints.some((constraint) =>
          constraintNodeIds(constraint).some(
            (nodeId) => nodeId !== conflict.nodeIds[0],
          ),
        );
      if (
        solveRetries >= MAX_CONFLICT_SOLVE_RETRIES ||
        (conflicts.length >= maxIterations && !componentIsTouched)
      ) {
        hasMoreConflicts = true;
        break;
      }
      const conflictNodeIds = new Set(conflict.nodeIds);
      const conflictIds = [
        ...new Set([
          ...conflict.constraintIds,
          ...focusedConstraints
            .filter((constraint) => touched.has(constraint.id))
            .map((constraint) => constraint.id),
        ]),
      ].filter((id) => {
        if (reportedConstraintIds.has(id)) return false;
        if (conflicts.length === 0) return true;
        const constraint = remaining.find((item) => item.id === id);
        return (
          constraint &&
          constraintNodeIds(constraint).every((nodeId) =>
            conflictNodeIds.has(nodeId),
          )
        );
      });
      conflicts.push({ ...conflict, constraintIds: conflictIds });
      for (const id of conflict.constraintIds) reportedConstraintIds.add(id);
      remaining = reduced;
      solveRetries += 1;
      if (removedBridge) {
        hasMoreConflicts = true;
        break;
      }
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

export { MINUTES_PER_DAY };
