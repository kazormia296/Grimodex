import type { ChronicleCalendar } from "@/features/chronicle/chronicleTime";
import { hasLoneSurrogate } from "@/features/narrative-extraction/source/digest";
import { freezeDeep } from "@/features/narrative-extraction/source/immutability";
import type { IntervalRelationConstraint } from "@/features/narrative-extraction/temporal/constraints";
import {
  buildTemporalConstraintGraph,
  type TemporalConstraintGraph,
  type TemporalDiagnostic,
} from "@/features/narrative-extraction/temporal/graph";
import {
  temporalTimelineKey,
  type TemporalTimelineRef,
} from "@/features/narrative-extraction/temporal/timeline";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import {
  eventNodeId,
  invalidAdapterInputDiagnostic,
  isNonEmpty,
  isValidAdapterCalendarIdentity,
  sceneNodeId,
  snapshotAdapterInput,
  type AdapterCalendarIdentity,
} from "./adapterTypes";
import { semanticFingerprint } from "./domainAdapterHelpers";
import {
  adaptEventTemporalRows,
  type EventTemporalDomainRow,
} from "./eventTemporalAdapter";
import { borrowedAxis, compareStartDates } from "./eventTimeAxisOrder";
import {
  adaptSceneTemporalRows,
  type SceneTemporalDomainRow,
} from "./sceneTemporalAdapter";
import { sceneTimeAxisOrder } from "./sceneTimeAxisOrder";
import type { StoryOrderDomainRow } from "./storyOrderAdapter";
import { timeAxisKey } from "./timeAxisKey";

type End =
  | { readonly kind: "scene"; readonly sceneId: string }
  | { readonly kind: "event"; readonly eventId: string };

export interface AuthorOrderPair {
  readonly orderId: string;
  readonly before: End;
  readonly after: End;
  readonly savedMark?: "undetermined";
}

type Scene = SceneTemporalDomainRow &
  Pick<StoryOrderDomainRow, "storyTimeOrder">;
type Row = Scene | EventTemporalDomainRow;

export interface AuthorOrderGraphsInput {
  readonly projectId: string;
  readonly scenes: readonly Scene[];
  readonly events: readonly EventTemporalDomainRow[];
  readonly pairs: readonly AuthorOrderPair[];
  readonly calendar: TemporalConstraintGraph["calendar"];
  readonly adapterCalendar: AdapterCalendarIdentity | null;
  readonly chronicleCalendar: ChronicleCalendar | null;
}

interface Axis {
  readonly timeline: TemporalTimelineRef;
  readonly graph: TemporalConstraintGraph;
}
interface AxisDiagnostics {
  readonly timeline: TemporalTimelineRef;
  readonly diagnostics: readonly TemporalDiagnostic[];
}
interface Comparison {
  readonly orderId: string;
  readonly timeline: TemporalTimelineRef;
  readonly basis: "story-order" | "dates" | "none";
  readonly kind: ReturnType<typeof compareStartDates>;
}
interface Undetermined {
  readonly orderId: string;
  readonly reason:
    | "missing-end"
    | "no-axis"
    | "cross-axis"
    | "no-calendar"
    | "invalid-row";
}
interface Annotation {
  readonly orderId: string;
  readonly kind:
    | "date-conflict"
    | "provisional-date"
    | "borrowed-time-axis"
    | "unknown-precision";
}

export type AuthorOrderGraphsResult =
  | {
      readonly ok: true;
      readonly axes: readonly Axis[];
      readonly results: readonly Comparison[];
      readonly undetermined: readonly Undetermined[];
      readonly annotations: readonly Annotation[];
      readonly adapterDiagnostics: readonly AxisDiagnostics[];
    }
  | { readonly ok: false; readonly diagnostics: readonly TemporalDiagnostic[] };

interface Candidate {
  before: Row;
  after: Row;
  result: Comparison;
  dateOrder: Comparison["kind"];
}

function start(row: Row) {
  if ("eventId" in row) return row;
  return {
    startTime: row.chronicleStartTime,
    startMinute: row.chronicleStartMinute,
    startGranularity: row.chronicleStartGranularity,
  };
}

function compare(
  orderId: string,
  timeline: TemporalTimelineRef,
  before: Row,
  after: Row,
  calendar: ChronicleCalendar | null,
): Candidate {
  const dateOrder = compareStartDates(start(before), start(after), calendar);
  let basis: Comparison["basis"] = "none";
  let kind: Comparison["kind"] = "undetermined";
  if ("sceneId" in before && "sceneId" in after) {
    const primaryIdentity = scopeDefaultAxes(MAIN_LINE_REFS);
    const [pair] = sceneTimeAxisOrder(
      [before, after].map((row) => ({
        ...row,
        queryIdentity:
          timeline.kind === "primary" ? primaryIdentity : row.queryIdentity,
      })),
    );
    if (pair) {
      basis = "story-order";
      kind = pair[0] === before.sceneId ? "before" : "after";
    }
  } else if (dateOrder !== "undetermined") {
    basis = "dates";
    kind = dateOrder;
  }
  return {
    before,
    after,
    result: { orderId, timeline, basis, kind },
    dateOrder,
  };
}

function marks({
  result: { orderId },
  dateOrder,
  before,
  after,
}: Candidate): Annotation[] {
  if (dateOrder === "undetermined") return [];
  const annotations: Annotation[] = [];
  if ("eventId" in before || "eventId" in after)
    annotations.push({ orderId, kind: "borrowed-time-axis" });
  if (
    dateOrder === "after" &&
    [before, after].every(
      (row) =>
        ("sceneId" in row ? row.chroniclePrecision : row.precision) === "exact",
    )
  )
    annotations.push({ orderId, kind: "date-conflict" });
  if (
    [before, after].some(
      (row) => "dateOrigin" in row && row.dateOrigin === "provisional",
    )
  )
    annotations.push({ orderId, kind: "provisional-date" });
  if (
    [before, after].some(
      (row) =>
        ("sceneId" in row ? row.chroniclePrecision : row.precision) ===
        "unknown",
    )
  )
    annotations.push({ orderId, kind: "unknown-precision" });
  return annotations;
}

function nodeId(row: Row) {
  return "sceneId" in row ? sceneNodeId(row.sceneId) : eventNodeId(row.eventId);
}

async function relation({
  result,
  before,
  after,
}: Candidate): Promise<IntervalRelationConstraint> {
  const value: Omit<IntervalRelationConstraint, "fingerprint"> = {
    id: `author-order:${encodeURIComponent(result.orderId)}`,
    kind: "interval-relation",
    leftNodeId: nodeId(before),
    relation: "before",
    rightNodeId: nodeId(after),
    authority: "user-confirmed",
    strictness: "hard",
    sourceIds: [],
  };
  return { ...value, fingerprint: await semanticFingerprint(value) };
}

async function adapt(
  input: AuthorOrderGraphsInput,
  timeline: TemporalTimelineRef,
  pairs: Candidate[],
) {
  const scenes = new Set<Scene>();
  const events = new Set<EventTemporalDomainRow>();
  for (const { before, after } of pairs) {
    for (const row of [before, after]) {
      if ("sceneId" in row) scenes.add(row);
      else events.add(row);
    }
  }
  const common = {
    projectId: input.projectId,
    timeline,
    calendar: input.adapterCalendar,
    chronicleCalendar: input.chronicleCalendar,
  };
  const [scene, event] = await Promise.all([
    adaptSceneTemporalRows({ ...common, rows: [...scenes] }),
    adaptEventTemporalRows({ ...common, rows: [...events] }),
  ]);
  return {
    nodes: [...scene.nodes, ...event.nodes],
    constraints: [...scene.constraints, ...event.constraints],
    diagnostics: [...scene.diagnostics, ...event.diagnostics],
  };
}

function byOrderId(a: { orderId: string }, b: { orderId: string }) {
  return cmpKeys(a.orderId, b.orderId);
}

function failure(diagnostic: TemporalDiagnostic): AuthorOrderGraphsResult {
  return freezeDeep({ ok: false, diagnostics: [diagnostic] });
}

export async function buildAuthorOrderGraphs(
  source: AuthorOrderGraphsInput,
): Promise<AuthorOrderGraphsResult> {
  const input = snapshotAdapterInput(source);
  if (!input) return failure(invalidAdapterInputDiagnostic());
  const scenes = new Map(input.scenes.map((row) => [row.sceneId, row]));
  const events = new Map(input.events.map((row) => [row.eventId, row]));
  if (
    scenes.size !== input.scenes.length ||
    events.size !== input.events.length
  ) {
    return failure({
      code: "TEMPORAL_GRAPH_DUPLICATE_NODE_ID",
      message: "Duplicate scene or event id",
    });
  }
  const ids = new Set(input.pairs.map(({ orderId }) => orderId));
  if (ids.size !== input.pairs.length) {
    return failure({
      code: "TEMPORAL_GRAPH_DUPLICATE_CONSTRAINT_ID",
      message: "Duplicate author order id",
    });
  }

  const identities = new Map(
    input.scenes.map((row) => [row.sceneId, row.queryIdentity]),
  );
  function resolve(end: End) {
    return end.kind === "scene"
      ? scenes.get(end.sceneId)
      : events.get(end.eventId);
  }
  function primary(identity: Scene["queryIdentity"]) {
    if (timeAxisKey(identity)?.kind === "primary") return true;
    const { timeline, worldline, narrativeLayer } = identity;
    return [timeline, worldline, narrativeLayer].every(
      (axis) =>
        axis.kind === "unresolved" &&
        (axis.reason === "legacy-axis-unknown" ||
          axis.reason === "author-unset"),
    );
  }
  function axis(row: Row) {
    if ("sceneId" in row) {
      return (
        timeAxisKey(row.queryIdentity) ??
        (primary(row.queryIdentity) ? ({ kind: "primary" } as const) : null)
      );
    }
    const linked = row.linkedSceneIds
      .map((id) => identities.get(id))
      .filter(
        (identity): identity is NonNullable<typeof identity> => !!identity,
      );
    if (row.linkedSceneIds.every((id) => !identities.has(id)))
      return { kind: "primary" } as const;
    const first = timeAxisKey(linked[0]);
    if (primary(linked[0]) && linked.every(primary))
      return { kind: "primary" } as const;
    if (
      !first ||
      !borrowedAxis(
        {
          ...row,
          linkedSceneIds: row.linkedSceneIds.filter((id) => identities.has(id)),
        },
        identities,
      )
    )
      return null;
    return first;
  }

  const groups = new Map<string, Candidate[]>();
  const undetermined: Undetermined[] = [];
  for (const pair of input.pairs) {
    const { orderId } = pair;
    const before = resolve(pair.before);
    const after = resolve(pair.after);
    if (!before || !after) {
      undetermined.push({ orderId, reason: "missing-end" });
      continue;
    }
    const left = axis(before);
    const right = axis(after);
    if (!left || !right) {
      undetermined.push({ orderId, reason: "no-axis" });
      continue;
    }
    const key = temporalTimelineKey(left);
    if (key !== temporalTimelineKey(right)) {
      undetermined.push({ orderId, reason: "cross-axis" });
      continue;
    }
    const group = groups.get(key) ?? [];
    group.push(compare(orderId, left, before, after, input.chronicleCalendar));
    groups.set(key, group);
  }

  const axes: Axis[] = [];
  const adapterDiagnostics: AxisDiagnostics[] = [];
  const accepted: Candidate[] = [];
  const validCalendar = isValidAdapterCalendarIdentity(input.adapterCalendar);
  for (const key of [...groups.keys()].sort()) {
    const candidates = groups.get(key)!;
    const { timeline } = candidates[0].result;
    const first = await adapt(input, timeline, candidates);
    adapterDiagnostics.push({ timeline, diagnostics: first.diagnostics });
    const available = new Set(first.nodes.map(({ id }) => id));
    const pairs = candidates.filter(({ before, after, result }) => {
      const missing = [before, after].filter(
        (row) =>
          !isNonEmpty("sceneId" in row ? row.sceneId : row.eventId) ||
          !available.has(nodeId(row)),
      );
      if (!missing.length) return true;
      const needsCalendar = missing.some(
        (row) => start(row).startGranularity !== "none",
      );
      undetermined.push({
        orderId: result.orderId,
        reason: needsCalendar && !validCalendar ? "no-calendar" : "invalid-row",
      });
      return false;
    });
    if (!pairs.length) continue;
    if (pairs.some(({ result }) => hasLoneSurrogate(result.orderId))) {
      return failure({
        code: "TEMPORAL_CONSTRAINT_INVALID_ID",
        message: "Author order id cannot be encoded",
      });
    }

    // Keep the first diagnostics, but not orphaned partners of rejected rows.
    const { nodes, constraints } = await adapt(input, timeline, pairs);
    const documentRefs = nodes.flatMap(({ subject }) =>
      subject.kind === "scene" ? [subject.documentRef] : [],
    );
    const built = await buildTemporalConstraintGraph({
      timeline,
      nodes,
      constraints: [
        ...constraints,
        ...(await Promise.all(
          pairs
            .filter(
              ({ before }) =>
                ("sceneId" in before
                  ? before.chronicleEndGranularity
                  : before.endGranularity) === "none",
            )
            .map(relation),
        )),
      ],
      calendar: input.calendar,
      coverage: {
        status: "complete",
        documentRefs: [...new Set(documentRefs)].sort(),
        omittedDocumentRefs: [],
      },
      diagnostics: first.diagnostics,
    });
    if (!built.ok) return built;
    axes.push({ timeline, graph: built.graph });
    accepted.push(...pairs);
  }
  accepted.sort((a, b) => byOrderId(a.result, b.result));
  return freezeDeep({
    ok: true,
    axes,
    results: accepted.map(({ result }) => result),
    undetermined: undetermined.sort(byOrderId),
    annotations: accepted.flatMap(marks),
    adapterDiagnostics,
  });
}
