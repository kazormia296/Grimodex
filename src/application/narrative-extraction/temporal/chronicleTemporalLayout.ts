import type { ChronicleDateInput } from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import type { TemporalTimelineRef } from "@/features/narrative-extraction/temporal/timeline";
import { temporalTimelineKey } from "@/features/narrative-extraction/temporal/timeline";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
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
  readonly certainty: ChronicleLayoutEvent["certainty"];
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
  /**
   * 矛盾の判定だけに使う指定（画面の段組みでは渡さない）。指定した日付の無い場面も
   * 節にし、日付のほかの線が輪になる時は、その輪にある登録も disagreements に入れる。
   */
  readonly judging?: { readonly undatedSceneIds: ReadonlySet<string> };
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
  sourceId: string;
  date: ChronicleDateInput | null;
  certainty: ChronicleLayoutEvent["certainty"];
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

function hasPath(
  outgoing: ReadonlyMap<string, Edge[]>,
  from: string,
  to: string,
): boolean {
  const pending = [from];
  const visited = new Set(pending);
  while (pending.length) {
    const current = pending.pop()!;
    if (current === to) return true;
    for (const edge of outgoing.get(current)!) {
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      pending.push(edge.to);
    }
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
        (scene.date !== null ||
          input.judging?.undatedSceneIds.has(scene.id) === true)
      );
    }),
  );
  const nodes: Node[] = [
    ...events.map((event) => ({
      id: `event:${event.id}`,
      kind: "event" as const,
      sourceId: event.id,
      date: event.hasDate ? event.start : null,
      certainty: event.certainty,
    })),
    ...scenes.map((scene) => ({
      id: `scene:${scene.id}`,
      kind: "scene" as const,
      sourceId: scene.id,
      date: scene.date,
      certainty: scene.certainty,
    })),
  ];
  const byEvent = new Map(
    events.map((event) => [event.id, `event:${event.id}`]),
  );
  const byScene = new Map(
    scenes.map((scene) => [scene.id, `scene:${scene.id}`]),
  );
  const incoming = new Map(nodes.map(({ id }) => [id, [] as Edge[]]));
  const outgoing = new Map(nodes.map(({ id }) => [id, [] as Edge[]]));
  const disagreements: string[] = [];
  function addEdge(edge: Edge) {
    // 確定日付の厳密な前後だけでは輪にならない。
    if (edge.reason.kind !== "日付" && hasPath(outgoing, edge.to, edge.from)) {
      disagreements.push(edge.id);
      if (input.judging && edge.reason.kind !== "登録") {
        for (const other of [...outgoing.values()].flat()) {
          if (
            other.reason.kind === "登録" &&
            hasPath(outgoing, edge.to, other.from) &&
            hasPath(outgoing, other.to, edge.from)
          )
            disagreements.push(other.id);
        }
      }
      return;
    }
    incoming.get(edge.to)!.push(edge);
    outgoing.get(edge.from)!.push(edge);
  }
  const dateNodes = nodes.filter(
    (node): node is Node & { date: ChronicleDateInput } =>
      node.date !== null && node.certainty === "確定",
  );
  for (let i = 0; i < dateNodes.length; i++)
    for (let j = i + 1; j < dateNodes.length; j++) {
      const left = dateNodes[i];
      const right = dateNodes[j];
      const order = compareStartDates(left.date, right.date, input.calendar);
      const from =
        order === "before" ? left.id : order === "after" ? right.id : null;
      const to =
        order === "before" ? right.id : order === "after" ? left.id : null;
      if (from && to)
        addEdge({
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
      addEdge({
        id: registration.id,
        from,
        to,
        // ほかの理由と同じ「前|後」の形にする（画面はこの 2 つの節を線で結ぶ）。
        reason: { kind: "登録", id: `${from}|${to}` },
      });
  }
  const primaryIdentity = scopeDefaultAxes(MAIN_LINE_REFS);
  for (const [before, after] of sceneTimeAxisOrder(
    scenes.map((scene) => ({
      sceneId: scene.id,
      queryIdentity:
        input.timeAxisKey.kind === "primary" ? primaryIdentity : scene.timeAxis,
      storyTimeOrder: scene.sceneTimeAxisOrder,
    })),
  )) {
    const from = byScene.get(before);
    const to = byScene.get(after);
    if (from && to)
      addEdge({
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
      addEdge({
        id: `causal:${relation.causeEventId}:${relation.resultEventId}`,
        from,
        to,
        reason: {
          kind: "因果",
          id: `${relation.causeEventId}|${relation.resultEventId}`,
        },
      });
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
  // 入る線が無く出る線だけある節は、出る線の先の段の手前へ寄せて表示する。
  const displayStages = new Map<string, number>();
  for (const { id } of nodes)
    displayStages.set(
      id,
      incoming.get(id)!.length === 0 && outgoing.get(id)!.length > 0
        ? Math.min(...outgoing.get(id)!.map(({ to }) => depth.get(to)! - 1))
        : depth.get(id)!,
    );
  const sections: ChronicleTemporalLayoutSection[] = [];
  const storageEventIds: string[] = [];
  for (const { id, sourceId, kind, date, certainty } of nodes) {
    const before = incoming.get(id)!;
    const after = outgoing.get(id)!;
    const constrained = before.length > 0 || after.length > 0;
    if (!constrained && kind === "event" && (!date || certainty === "不明")) {
      storageEventIds.push(sourceId);
      continue;
    }
    const reasons = [
      ...before.map(({ reason }) => reason),
      ...after.map(({ reason }) => reason),
    ].sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
    let earliestStage = depth.get(id)!;
    let latestStage = latest.get(id)!;
    if (date && certainty === "おおよそ") {
      reasons.push({ kind: "日付", id: sourceId, provisional: true });
      if (!constrained) {
        for (const anchor of dateNodes) {
          const order = compareStartDates(anchor.date, date, input.calendar);
          if (order === "before")
            earliestStage = Math.max(
              earliestStage,
              displayStages.get(anchor.id)! + 1,
            );
          if (order === "after")
            latestStage = Math.min(latestStage, latest.get(anchor.id)! - 1);
        }
        // 見込みだけで段を増やさず、間に空きがなければ隣接する段を帯にする。
        earliestStage = Math.min(earliestStage, maxDepth);
        latestStage = Math.max(latestStage, 0);
        if (earliestStage > latestStage)
          [earliestStage, latestStage] = [latestStage, earliestStage];
      }
    }
    const stage =
      before.length === 0 && after.length > 0
        ? displayStages.get(id)!
        : earliestStage;
    sections.push({
      id: sourceId,
      kind,
      stage,
      earliestStage,
      latestStage,
      state: constrained ? "決定" : "未定",
      reasons,
    });
  }
  return {
    sections,
    storageEventIds: storageEventIds.sort(),
    disagreements: disagreements.sort(),
  };
}

/**
 * ほかの登録・日付・場面の順・因果と合わない登録の id。時間軸ごとに判定するので、
 * 画面の段組み（主な時間軸）に出ない組も対象になる。
 */
export function findChronicleRegistrationConflicts(
  input: ChronicleTemporalLayoutInput,
): Set<string> {
  const identities = new Map(
    input.scenes.map(({ id, timeAxis }) => [id, timeAxis]),
  );
  const ends = new Set(
    input.registrations.flatMap((row) => [row.beforeId, row.afterId]),
  );
  const axes = new Map<string, TemporalTimelineRef>();
  const addAxis = (axis: TemporalTimelineRef | null) => {
    if (axis) axes.set(temporalTimelineKey(axis), axis);
  };
  for (const { id, linkedSceneIds } of input.events)
    if (ends.has(id)) addAxis(authorTimeAxis({ linkedSceneIds }, identities));
  for (const { id, timeAxis } of input.scenes)
    if (ends.has(id))
      addAxis(
        authorTimeAxis({ sceneId: id, queryIdentity: timeAxis }, identities),
      );

  const conflicts = new Set<string>();
  const registrationIds = new Set(input.registrations.map(({ id }) => id));
  for (const timeAxisKey of axes.values()) {
    const { disagreements } = buildChronicleTemporalLayout({
      ...input,
      timeAxisKey,
      judging: { undatedSceneIds: ends },
    });
    for (const id of disagreements)
      if (registrationIds.has(id)) conflicts.add(id);
  }

  // 時間軸をまたぐ組は上の判定に入らないので、登録だけの輪は別に調べる。
  const known = new Set([
    ...input.events.map(({ id }) => id),
    ...input.scenes.map(({ id }) => id),
  ]);
  const outgoing = new Map([...known].map((id) => [id, [] as Edge[]]));
  for (const row of [...input.registrations].sort(
    (a, b) => a.createdOrder - b.createdOrder || a.id.localeCompare(b.id),
  )) {
    if (!known.has(row.beforeId) || !known.has(row.afterId)) continue;
    if (hasPath(outgoing, row.afterId, row.beforeId)) {
      conflicts.add(row.id);
      continue;
    }
    outgoing.get(row.beforeId)!.push({
      id: row.id,
      from: row.beforeId,
      to: row.afterId,
      reason: { kind: "登録", id: `${row.beforeId}|${row.afterId}` },
    });
  }
  return conflicts;
}
