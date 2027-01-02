import type {
  ChronicleDateInput,
  ChronicleSpan,
} from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import type { TemporalTimelineRef } from "@/features/narrative-extraction/temporal/timeline";
import { temporalTimelineKey } from "@/features/narrative-extraction/temporal/timeline";
import type { SceneEventLink } from "@/lib/chronicleTemporalInputs";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { authorTimeAxis } from "./authorTimeAxis";
import {
  drawTimeEvidence,
  type DrawTimeConflict,
  type LayoutDate,
} from "./drawTimeEvidence";
import { compareStartDates } from "./eventTimeAxisOrder";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import { sceneTimeAxisOrder } from "./sceneTimeAxisOrder";
import type { StoryOrderDomainRow } from "./storyOrderAdapter";

export interface ChronicleLayoutEvent {
  readonly id: string;
  readonly timeAxis: TemporalTimelineRef;
  readonly start: LayoutDate;
  readonly sceneBindings?: readonly SceneEventLink[];
  readonly certainty: "確定" | "おおよそ" | "不明";
  readonly linkedSceneIds: readonly string[];
  readonly hasDate: boolean;
}

export interface ChronicleLayoutScene {
  readonly id: string;
  readonly timeAxis: Binding["queryIdentity"];
  readonly date: LayoutDate | null;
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
}

export type ChronicleLayoutReasonKind =
  | "日付"
  | "登録"
  | "因果"
  | "場面の順"
  | "間に起きる";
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
  readonly borrowedSpan?: ChronicleSpan;
}

export interface ChronicleTemporalLayoutResult {
  readonly sections: readonly ChronicleTemporalLayoutSection[];
  readonly storageEventIds: readonly string[];
  readonly disagreements: readonly string[];
  readonly drawConflicts?: readonly DrawTimeConflict[];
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
  const axisScenes = sorted(
    input.scenes.filter((scene) => {
      const axis = authorTimeAxis(
        { sceneId: scene.id, queryIdentity: scene.timeAxis },
        identities,
      );
      return axis !== null && temporalTimelineKey(axis) === selected;
    }),
  );
  const draw = drawTimeEvidence({
    events,
    scenes: axisScenes,
    calendar: input.calendar,
  });
  // 借りた場面は前後のグラフ（登録・場面の順を含む）には加えない。
  const scenes = axisScenes.filter((scene) => scene.date !== null);
  const undatedScenes = axisScenes
    .filter((scene) => scene.date === null)
    .sort((a, b) => {
      if (a.sceneTimeAxisOrder === null)
        return b.sceneTimeAxisOrder === null ? a.id.localeCompare(b.id) : 1;
      if (b.sceneTimeAxisOrder === null) return -1;
      return (
        cmpKeys(a.sceneTimeAxisOrder, b.sceneTimeAxisOrder) ||
        a.id.localeCompare(b.id)
      );
    });
  const nodes: Node[] = [
    ...events.map((event) => ({
      id: `event:${event.id}`,
      kind: "event" as const,
      sourceId: event.id,
      date: event.hasDate ? event.start : null,
      certainty: event.certainty,
    })),
    ...axisScenes
      .filter((scene) => scene.date || draw.borrowed.has(`scene:${scene.id}`))
      .map((scene) => ({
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
  function addEdge(edge: Edge): boolean {
    // 確定日付の厳密な前後だけでは輪にならない。
    if (edge.reason.kind !== "日付" && hasPath(outgoing, edge.to, edge.from)) {
      disagreements.push(edge.id);
      return false;
    }
    incoming.get(edge.to)!.push(edge);
    outgoing.get(edge.from)!.push(edge);
    return true;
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

  const carriedPairs = new Set(
    [...outgoing].flatMap(([from, edges]) =>
      edges.map(({ to }) => `${from}|${to}`),
    ),
  );
  for (const event of events) {
    const eventNode = byEvent.get(event.id);
    if (!eventNode) continue;
    for (const link of [...(event.sceneBindings ?? [])].sort((a, b) =>
      a.sceneId.localeCompare(b.sceneId),
    )) {
      if (link.kind !== "draw") continue;
      const sceneNode = byScene.get(link.sceneId);
      if (!sceneNode) continue;
      const reasonId = `during:event:${event.id}:scene:${link.sceneId}`;
      const carry = (from: string, to: string) => {
        const pair = `${from}|${to}`;
        if (carriedPairs.has(pair)) return;
        carriedPairs.add(pair);
        if (
          !addEdge({
            id: reasonId,
            from,
            to,
            reason: { kind: "間に起きる", id: reasonId },
          })
        )
          disagreements.push(reasonId);
      };
      for (const edge of [...(incoming.get(sceneNode) ?? [])])
        carry(edge.from, eventNode);
      for (const edge of [...(outgoing.get(sceneNode) ?? [])])
        carry(eventNode, edge.to);
    }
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
    const during = draw.during.get(id) ?? [];
    const borrowed = draw.borrowed.get(id);
    const positioned =
      borrowed || (date && (certainty !== "不明" || during.length > 0));
    if (!constrained && kind === "event" && !positioned) {
      storageEventIds.push(sourceId);
      continue;
    }
    const reasons = [
      ...new Map(
        [
          ...during,
          ...before.map(({ reason }) => reason),
          ...after.map(({ reason }) => reason),
        ].map((reason) => [
          `${reason.kind}:${reason.id}:${reason.provisional ?? false}`,
          reason,
        ]),
      ).values(),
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
        displayStages.set(id, earliestStage);
      }
    }
    sections.push({
      id: sourceId,
      kind,
      stage: displayStages.get(id)!,
      earliestStage,
      latestStage,
      state: constrained ? "決定" : "未定",
      reasons,
      ...(borrowed && { borrowedSpan: borrowed.span }),
    });
  }
  // 貸し手の見込みの段も揃ってから、前後の線がない借り手だけを寄せる。
  for (const [index, section] of sections.entries()) {
    if (!section.borrowedSpan || section.state === "決定") continue;
    const { sources } = draw.borrowed.get(`${section.kind}:${section.id}`)!;
    const stages = sources.map((source) => displayStages.get(source)!);
    const latestStage = Math.max(...stages);
    const earliestStage =
      section.kind === "scene" ? Math.min(...stages) : latestStage;
    sections[index] = {
      ...section,
      stage: earliestStage,
      earliestStage,
      latestStage,
    };
  }
  sections.push(
    ...undatedScenes.map(({ id }) => ({
      id,
      kind: "scene" as const,
      stage: maxDepth + 1,
      earliestStage: maxDepth + 1,
      latestStage: maxDepth + 1,
      state: "未定" as const,
      reasons: [],
    })),
  );
  return {
    sections,
    storageEventIds: storageEventIds.sort(),
    disagreements: [...new Set(disagreements)].sort(),
    ...(draw.during.size > 0 && { drawConflicts: draw.conflicts }),
  };
}

type Graph = Map<string, string[]>;

function reaches(graphs: readonly Graph[], from: string, to: string): boolean {
  const pending = [from];
  const visited = new Set(pending);
  while (pending.length) {
    const current = pending.pop()!;
    for (const graph of graphs) {
      for (const next of graph.get(current) ?? []) {
        if (next === to) return true;
        if (visited.has(next)) continue;
        visited.add(next);
        pending.push(next);
      }
    }
  }
  return false;
}

function link(graph: Graph, from: string, to: string) {
  const next = graph.get(from);
  if (next) next.push(to);
  else graph.set(from, [to]);
}

/**
 * 日付・場面の順・因果・ほかの登録と合わない登録の id。
 *
 * 画面の段組みは登録を順に置くため判定には使わず、日付・場面の順・因果の線を先に置いてから、
 * 登録を作成の古い順に調べる。日付の線と輪になる場面の順の線、それまでの線と輪になる因果の線は
 * 置かない（輪があると、それを通る道で誤って判定する）。場面の順の線は隣り合う場面の間だけなので、
 * 置けなかった線があっても順が切れないように、登録の端の場面どうしの線も置く。日付と場面の順は同じ時間軸の中だけで比べ、因果と登録は
 * 時間軸をまたいで扱う。日付などの線だけで同じ前後が言える登録は、因果と直接逆向きの時を
 * 除いて矛盾にしない（線どうしの食い違いは登録のせいではない）。
 */
export function findChronicleRegistrationConflicts(
  input: Omit<ChronicleTemporalLayoutInput, "timeAxisKey">,
): Set<string> {
  const identities = new Map(
    input.scenes.map(({ id, timeAxis }) => [id, timeAxis]),
  );
  const primaryIdentity = scopeDefaultAxes(MAIN_LINE_REFS);
  const known = new Set<string>();
  const base: Graph = new Map();

  const datedByAxis = new Map<
    string,
    { id: string; date: Parameters<typeof compareStartDates>[0] }[]
  >();
  const addDated = (
    axis: string,
    id: string,
    date: Parameters<typeof compareStartDates>[0],
  ) => {
    const rows = datedByAxis.get(axis);
    if (rows) rows.push({ id, date });
    else datedByAxis.set(axis, [{ id, date }]);
  };
  for (const event of input.events) {
    known.add(event.id);
    const axis = authorTimeAxis(
      { linkedSceneIds: event.linkedSceneIds },
      identities,
    );
    if (axis && event.hasDate && event.certainty === "確定")
      addDated(temporalTimelineKey(axis), event.id, event.start);
  }
  const orderedScenes = [];
  for (const scene of input.scenes) {
    known.add(scene.id);
    const axis = authorTimeAxis(
      { sceneId: scene.id, queryIdentity: scene.timeAxis },
      identities,
    );
    if (!axis) continue;
    if (scene.date && scene.certainty === "確定")
      addDated(temporalTimelineKey(axis), scene.id, scene.date);
    orderedScenes.push({
      sceneId: scene.id,
      queryIdentity: axis.kind === "primary" ? primaryIdentity : scene.timeAxis,
      storyTimeOrder: scene.sceneTimeAxisOrder,
    });
  }

  for (const rows of datedByAxis.values()) {
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++) {
        const order = compareStartDates(
          rows[i].date,
          rows[j].date,
          input.calendar,
        );
        if (order === "before") link(base, rows[i].id, rows[j].id);
        if (order === "after") link(base, rows[j].id, rows[i].id);
      }
  }
  const addUnlessCycle = (before: string, after: string) => {
    if (!reaches([base], after, before)) link(base, before, after);
  };
  const ends = new Set(
    input.registrations.flatMap((row) => [row.beforeId, row.afterId]),
  );
  for (const [before, after] of [
    ...sceneTimeAxisOrder(orderedScenes),
    ...sceneTimeAxisOrder(
      orderedScenes.filter(({ sceneId }) => ends.has(sceneId)),
    ),
  ])
    addUnlessCycle(before, after);
  const causal: Graph = new Map();
  for (const { causeEventId, resultEventId } of [...input.causalRelations].sort(
    (a, b) =>
      a.causeEventId.localeCompare(b.causeEventId) ||
      a.resultEventId.localeCompare(b.resultEventId),
  )) {
    if (!known.has(causeEventId) || !known.has(resultEventId)) continue;
    addUnlessCycle(causeEventId, resultEventId);
    link(causal, causeEventId, resultEventId);
  }

  const conflicts = new Set<string>();
  const accepted: Graph = new Map();
  for (const { id, beforeId, afterId } of [...input.registrations].sort(
    (a, b) => a.createdOrder - b.createdOrder || a.id.localeCompare(b.id),
  )) {
    if (!known.has(beforeId) || !known.has(afterId)) continue;
    if (
      causal.get(afterId)?.includes(beforeId) ||
      (!reaches([base], beforeId, afterId) &&
        reaches([base, accepted], afterId, beforeId))
    )
      conflicts.add(id);
    else link(accepted, beforeId, afterId);
  }
  return conflicts;
}
