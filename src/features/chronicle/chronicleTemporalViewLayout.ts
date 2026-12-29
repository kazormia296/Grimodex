import type {
  ChronicleTemporalLayoutResult,
  ChronicleTemporalLayoutSection,
} from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";
import type { EventRow } from "./api";
import type { LayoutLane } from "./chronicleLayout";
import { realEventId } from "./chronicleLayout";
import { SCENE_EVENT_PREFIX } from "./sceneEventAdapter";

export const TEMPORAL_STAGE_WIDTH = 176;
export const TEMPORAL_ROW_HEIGHT = 56;
export const TEMPORAL_LANE_NAME_WIDTH = 128;

export interface TemporalViewSection extends ChronicleTemporalLayoutSection {
  eventId: string;
}

export interface TemporalViewEdge {
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dashed: boolean;
}

export function buildChronicleTemporalViewLayout(
  events: readonly EventRow[],
  layout: ChronicleTemporalLayoutResult,
  lanes: readonly LayoutLane[],
  viewport: { left: number; width: number },
  showCausalEdges: boolean,
) {
  const eventById = new Map(events.map((event) => [event.id, event]));
  // 読み直し中も、日付を外した場面に古い線を残さない。
  const sections: TemporalViewSection[] = layout.sections
    .map((section) => ({
      ...section,
      eventId:
        section.kind === "scene"
          ? `${SCENE_EVENT_PREFIX}${section.id.replace(/^scene:/, "")}`
          : section.id.replace(/^event:/, ""),
    }))
    .filter(
      (section) => section.kind !== "scene" || eventById.has(section.eventId),
    );
  const laneKey = (lane: LayoutLane) =>
    lane.unassigned
      ? lane.groupId
        ? `__group_${lane.groupId}`
        : "__unassigned"
      : (lane.codexId ?? "__unassigned");
  const laneRows = lanes.map((lane) => ({
    id: laneKey(lane),
    name: lane.name,
    eventIds: lane.eventIds,
  }));
  const laneIdsByEvent = new Map<string, string[]>();
  for (const lane of laneRows) {
    for (const id of lane.eventIds) {
      const eventId = realEventId(id);
      const ids = laneIdsByEvent.get(eventId) ?? [];
      if (!ids.includes(lane.id)) ids.push(lane.id);
      laneIdsByEvent.set(eventId, ids);
    }
  }
  const sectionLanes = new Map(
    sections.map((section) => [
      section.id,
      laneIdsByEvent.get(section.eventId) ?? [],
    ]),
  );
  const laneIds = laneRows.map(({ id }) => id);
  const laneIdSet = new Set(laneIds);
  for (const ids of sectionLanes.values()) {
    for (const id of ids) {
      if (!laneIdSet.has(id)) {
        laneIdSet.add(id);
        laneIds.push(id);
      }
    }
  }
  const laneNames = new Map(laneRows.map(({ id, name }) => [id, name]));
  const laneTop = new Map<string, number>();
  const laneHeight = new Map<string, number>();
  const nodeY = new Map<string, number>();
  const sectionsByLane = new Map(
    laneIds.map((id) => [id, [] as TemporalViewSection[]]),
  );
  for (const section of sections) {
    for (const laneId of sectionLanes.get(section.id) ?? []) {
      sectionsByLane.get(laneId)?.push(section);
    }
  }
  let contentHeight = 0;
  for (const laneId of laneIds) {
    const inLane = sectionsByLane.get(laneId) ?? [];
    const byStage = new Map<number, TemporalViewSection[]>();
    for (const section of inLane) {
      const stage = section.stage ?? 0;
      const sameStage = byStage.get(stage) ?? [];
      sameStage.push(section);
      byStage.set(stage, sameStage);
    }
    const maxAtStage = Math.max(
      1,
      ...[...byStage.values()].map((rows) => rows.length),
    );
    const height = Math.max(TEMPORAL_ROW_HEIGHT, 20 + maxAtStage * 32);
    laneTop.set(laneId, contentHeight);
    laneHeight.set(laneId, height);
    for (const sameStage of byStage.values()) {
      sameStage.sort((a, b) => a.id.localeCompare(b.id));
      sameStage.forEach((section, index) =>
        nodeY.set(`${section.id}:${laneId}`, contentHeight + 16 + index * 32),
      );
    }
    contentHeight += height;
  }
  const stageValues = sections.map(({ stage }) => stage ?? 0);
  const minStage = Math.min(0, ...stageValues);
  const maxStage = Math.max(0, ...stageValues);
  const xFor = (stage: number | null) =>
    TEMPORAL_LANE_NAME_WIDTH +
    24 +
    ((stage ?? 0) - minStage) * TEMPORAL_STAGE_WIDTH;
  const yFor = (id: string) => {
    const laneId = sectionLanes.get(id)?.[0] ?? "__unassigned";
    return nodeY.get(`${id}:${laneId}`) ?? laneTop.get(laneId) ?? 16;
  };
  const sectionById = new Map(sections.map((section) => [section.id, section]));
  const visibleSections = sections.filter(({ stage }) => {
    const x = xFor(stage);
    return (
      x >= viewport.left - TEMPORAL_STAGE_WIDTH &&
      x <= viewport.left + viewport.width + TEMPORAL_STAGE_WIDTH
    );
  });
  const edges: TemporalViewEdge[] = [];
  const normalize = (id: string) =>
    id.startsWith("event:") || id.startsWith("scene:") ? id.slice(6) : id;
  for (const section of visibleSections) {
    for (const reason of section.reasons) {
      if (!showCausalEdges && reason.kind === "因果") continue;
      const [fromId, toId] = reason.id.split("|");
      if (!fromId || !toId) continue;
      const from = sectionById.get(normalize(fromId));
      const to = sectionById.get(normalize(toId));
      if (!from || !to) continue;
      const key = `${from.id}:${to.id}`;
      const existing = edges.findIndex(
        (edge) => `${edge.from}:${edge.to}` === key,
      );
      if (existing >= 0) {
        edges[existing].dashed ||= reason.kind === "因果";
        continue;
      }
      edges.push({
        from: from.id,
        to: to.id,
        x1: xFor(from.stage) + 88,
        y1: yFor(from.id) + 4,
        x2: xFor(to.stage) - 8,
        y2: yFor(to.id) + 4,
        dashed: reason.kind === "因果",
      });
    }
  }
  return {
    eventById,
    sections,
    sectionLanes,
    laneIds,
    laneNames,
    laneTop,
    laneHeight,
    nodeY,
    edges,
    stageWidth: xFor(maxStage + 1) + 24,
    stageCount: maxStage - minStage + 1,
    minStage,
    contentHeight: Math.max(TEMPORAL_ROW_HEIGHT, contentHeight),
    xFor,
    storageEvents: layout.storageEventIds.flatMap((id) => {
      const event = eventById.get(id);
      return event ? [event] : [];
    }),
  };
}
