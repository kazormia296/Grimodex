import type { ChronicleDateInput } from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import type { TemporalTimelineRef } from "@/features/narrative-extraction/temporal/timeline";
import { temporalTimelineKey } from "@/features/narrative-extraction/temporal/timeline";
import { authorTimeAxis } from "./authorTimeAxis";
import { compareStartDates } from "./eventTimeAxisOrder";
import { sceneTimeAxisOrder } from "./sceneTimeAxisOrder";
import type { StoryOrderDomainRow } from "./storyOrderAdapter";

export interface ChronicleLayoutEvent {
  readonly id: string;
  readonly timeAxis: TemporalTimelineRef;
  readonly start: ChronicleDateInput;
  readonly certainty: "確定" | "おおよそ" | "不明";
  readonly linkedSceneIds: readonly string[];
  readonly hasDate: boolean;
}

export interface ChronicleLayoutScene {
  readonly id: string;
  readonly timeAxis: Binding["queryIdentity"];
  readonly date: ChronicleDateInput | null;
  readonly sceneTimeAxisOrder: Pick<
    StoryOrderDomainRow,
    "storyTimeOrder"
  >["storyTimeOrder"];
}

export interface ChronicleLayoutRegistration {
  readonly id: string;
  readonly beforeId: string;
  readonly afterId: string;
  readonly createdOrder: number;
}

export interface ChronicleLayoutCausality {
  readonly causeEventId: string;
  readonly resultEventId: string;
}

export interface ChronicleTemporalLayoutInput {
  readonly timeAxisKey: TemporalTimelineRef;
  readonly events: readonly ChronicleLayoutEvent[];
  readonly scenes: readonly ChronicleLayoutScene[];
  readonly registrations: readonly ChronicleLayoutRegistration[];
  readonly causalRelations: readonly ChronicleLayoutCausality[];
  readonly calendar: Parameters<typeof compareStartDates>[2];
}

export type ChronicleLayoutReasonKind = "日付" | "登録" | "因果" | "場面の順";
export interface ChronicleLayoutReason {
  readonly kind: ChronicleLayoutReasonKind;
  readonly id: string;
  readonly provisional?: true;
}

export interface ChronicleTemporalLayoutSection {
  readonly id: string;
  readonly kind: "event" | "scene";
  readonly stage: number | null;
  readonly earliestStage: number | null;
  readonly latestStage: number | null;
  readonly state: "決定" | "未定";
  readonly reasons: readonly ChronicleLayoutReason[];
}

export interface ChronicleTemporalLayoutResult {
  readonly sections: readonly ChronicleTemporalLayoutSection[];
  readonly storageEventIds: readonly string[];
  readonly disagreements: readonly string[];
}

type Node = {
  id: string;
  kind: "event" | "scene";
  event?: ChronicleLayoutEvent;
  scene?: ChronicleLayoutScene;
};
type Edge = {
  id: string;
  from: string;
  to: string;
  reason: ChronicleLayoutReason;
};

function sorted<T extends { id: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.id.localeCompare(b.id));
}

function hasPath(edges: readonly Edge[], from: string, to: string): boolean {
  const pending = [from];
  const visited = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current === to) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const edge of edges) if (edge.from === current) pending.push(edge.to);
  }
  return false;
}

export function buildChronicleTemporalLayout(
  input: ChronicleTemporalLayoutInput,
): ChronicleTemporalLayoutResult {
  const selected = temporalTimelineKey(input.timeAxisKey);
  const identities = new Map(
    input.scenes.map(({ id, timeAxis }) => [id, timeAxis]),
  );
  const events = sorted(
    input.events.filter((event) => {
      const axis = authorTimeAxis(
        { linkedSceneIds: event.linkedSceneIds },
        identities,
      );
      return axis !== null && temporalTimelineKey(axis) === selected;
    }),
  );
  const scenes = sorted(
    input.scenes.filter((scene) => {
      const axis = authorTimeAxis(
        { sceneId: scene.id, queryIdentity: scene.timeAxis },
        identities,
      );
      return (
        axis !== null &&
        temporalTimelineKey(axis) === selected &&
        scene.date !== null
      );
    }),
  );
  const nodes: Node[] = [
    ...events.map((event) => ({
      id: `event:${event.id}`,
      kind: "event" as const,
      event,
    })),
    ...scenes.map((scene) => ({
      id: `scene:${scene.id}`,
      kind: "scene" as const,
      scene,
    })),
  ];
  const byEvent = new Map(
    events.map((event) => [event.id, `event:${event.id}`]),
  );
  const byScene = new Map(
    scenes.map((scene) => [scene.id, `scene:${scene.id}`]),
  );
  const edges: Edge[] = [];
  const dateNodes = nodes.filter(({ event, scene }) => scene || event?.hasDate);
  for (let i = 0; i < dateNodes.length; i++)
    for (let j = i + 1; j < dateNodes.length; j++) {
      const left = dateNodes[i];
      const right = dateNodes[j];
      if (
        left.event?.certainty === "おおよそ" ||
        right.event?.certainty === "おおよそ" ||
        left.event?.certainty === "不明" ||
        right.event?.certainty === "不明"
      )
        continue;
      const leftDate = left.event?.start ?? left.scene?.date;
      const rightDate = right.event?.start ?? right.scene?.date;
      if (!leftDate || !rightDate) continue;
      const order = compareStartDates(leftDate, rightDate, input.calendar);
      const from =
        order === "before" ? left.id : order === "after" ? right.id : null;
      const to =
        order === "before" ? right.id : order === "after" ? left.id : null;
      if (from && to)
        edges.push({
          id: `date:${from}:${to}`,
          from,
          to,
          reason: { kind: "日付", id: `${from}|${to}` },
        });
    }
  for (const registration of [...input.registrations].sort(
    (a, b) => a.createdOrder - b.createdOrder || a.id.localeCompare(b.id),
  )) {
    const from =
      byEvent.get(registration.beforeId) ?? byScene.get(registration.beforeId);
    const to =
      byEvent.get(registration.afterId) ?? byScene.get(registration.afterId);
    if (from && to)
      edges.push({
        id: registration.id,
        from,
        to,
        reason: { kind: "登録", id: registration.id },
      });
  }
  for (const [before, after] of sceneTimeAxisOrder(
    input.scenes.map((scene) => ({
      sceneId: scene.id,
      queryIdentity: scene.timeAxis,
      storyTimeOrder: scene.sceneTimeAxisOrder,
    })),
  )) {
    const from = byScene.get(before);
    const to = byScene.get(after);
    if (from && to)
      edges.push({
        id: `scene-order:${before}:${after}`,
        from,
        to,
        reason: { kind: "場面の順", id: `${before}|${after}` },
      });
  }
  for (const relation of [...input.causalRelations].sort(
    (a, b) =>
      a.causeEventId.localeCompare(b.causeEventId) ||
      a.resultEventId.localeCompare(b.resultEventId),
  )) {
    const from = byEvent.get(relation.causeEventId);
    const to = byEvent.get(relation.resultEventId);
    if (from && to)
      edges.push({
        id: `causal:${relation.causeEventId}:${relation.resultEventId}`,
        from,
        to,
        reason: {
          kind: "因果",
          id: `${relation.causeEventId}|${relation.resultEventId}`,
        },
      });
  }

  const accepted: Edge[] = [];
  const disagreements: string[] = [];
  for (const edge of edges) {
    // Strict date comparisons are acyclic; only authored/cause/story edges can close a cycle.
    if (edge.reason.kind === "日付") {
      accepted.push(edge);
    } else if (edge.from === edge.to || hasPath(accepted, edge.to, edge.from)) {
      disagreements.push(edge.id);
    } else {
      accepted.push(edge);
    }
  }
  const incoming = new Map(nodes.map(({ id }) => [id, [] as Edge[]]));
  const outgoing = new Map(nodes.map(({ id }) => [id, [] as Edge[]]));
  for (const edge of accepted) {
    incoming.get(edge.to)!.push(edge);
    outgoing.get(edge.from)!.push(edge);
  }
  const depth = new Map<string, number>();
  const visit = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    const value = Math.max(
      0,
      ...incoming.get(id)!.map((edge) => visit(edge.from) + 1),
    );
    depth.set(id, value);
    return value;
  };
  const maxDepth = Math.max(0, ...nodes.map(({ id }) => visit(id)));
  const latest = new Map<string, number>();
  const reverseVisit = (id: string): number => {
    const cached = latest.get(id);
    if (cached !== undefined) return cached;
    const value = Math.min(
      maxDepth,
      ...outgoing.get(id)!.map((edge) => reverseVisit(edge.to) - 1),
    );
    latest.set(id, value);
    return value;
  };
  for (const { id } of nodes) reverseVisit(id);
  const sections = nodes
    .map((node) => {
      const key = node.id;
      const before = incoming.get(key)!;
      const after = outgoing.get(key)!;
      const constrained = before.length > 0 || after.length > 0;
      const stage = depth.get(key)!;
      const reasons = [
        ...before.map(({ reason }) => reason),
        ...after.map(({ reason }) => reason),
      ].sort(
        (a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
      );
      if (node.event?.certainty === "おおよそ" && node.event.hasDate)
        reasons.push({ kind: "日付", id: node.event.id, provisional: true });
      return {
        id: node.id.slice(node.id.indexOf(":") + 1),
        kind: node.kind,
        stage,
        earliestStage: depth.get(key)!,
        latestStage: constrained ? latest.get(key)! : maxDepth,
        state: constrained ? ("決定" as const) : ("未定" as const),
        reasons,
      };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const connectedEvents = new Set(
    accepted.flatMap(({ from, to }) => [from, to]),
  );
  const storageEventIds = events
    .filter(
      (event) =>
        !connectedEvents.has(byEvent.get(event.id)!) &&
        (!event.hasDate || event.certainty === "不明"),
    )
    .map(({ id }) => id)
    .sort();
  return { sections, storageEventIds, disagreements: disagreements.sort() };
}
