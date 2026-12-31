import {
  eventSpan,
  type ChronicleDateInput,
  type ChronicleEventSpanRow,
  type ChronicleSpan,
} from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import type {
  ChronicleLayoutReason,
  ChronicleTemporalLayoutInput,
} from "./chronicleTemporalLayout";

export type LayoutDate = ChronicleDateInput & Partial<ChronicleEventSpanRow>;

type Position = { id: string; span: ChronicleSpan };
export interface DrawTimeConflict {
  readonly eventId: string;
  readonly left: Position;
  readonly right: Position;
}

/** 同じ時間軸の、作者が位置を与えた側だけを貸し手にする。 */
export function drawTimeEvidence({
  events,
  scenes,
  calendar,
}: Pick<ChronicleTemporalLayoutInput, "events" | "scenes" | "calendar">) {
  const during = new Map<string, ChronicleLayoutReason[]>();
  const borrowed = new Map<
    string,
    { span: ChronicleSpan; sources: string[] }
  >();
  const conflicts: DrawTimeConflict[] = [];
  const sceneById = new Map(scenes.map((scene) => [scene.id, scene]));

  function spanOf(date: LayoutDate) {
    return eventSpan(
      { endTime: null, endMinute: null, endGranularity: "none", ...date },
      calendar,
    );
  }
  function addReason(id: string, reason: ChronicleLayoutReason) {
    const reasons = during.get(id) ?? [];
    reasons.push(reason);
    during.set(id, reasons);
  }

  for (const event of events) {
    const links = event.linkedSceneLinks?.filter(({ kind }) => kind === "draw");
    if (!links?.length) continue;
    const eventKey = `event:${event.id}`;
    const eventTime = event.hasDate && spanOf(event.start);
    const positions: Position[] = [];
    for (const { sceneId } of links.sort((a, b) =>
      a.sceneId.localeCompare(b.sceneId),
    )) {
      const scene = sceneById.get(sceneId);
      if (!scene) continue;
      const id = `scene:${sceneId}`;
      // 「前|後」の矢印ではないので、両端に同じ包含関係の id を付ける。
      const reason = {
        kind: "間に起きる",
        id: `during:${eventKey}:${id}`,
      } as const;
      addReason(eventKey, reason);
      addReason(id, reason);
      const span = scene.date && spanOf(scene.date);
      if (span) {
        positions.push({ id, span });
      } else if (eventTime) {
        const previous = borrowed.get(id);
        if (previous) {
          previous.span.start = Math.min(previous.span.start, eventTime.start);
          previous.span.end = Math.max(previous.span.end, eventTime.end);
          previous.sources.push(eventKey);
        } else {
          borrowed.set(id, { span: { ...eventTime }, sources: [eventKey] });
        }
      }
    }
    if (!positions.length) continue;
    // 出来事自身と各場面、場面どうしの両方を調べる。接するだけの区間は重ならない。
    if (eventTime) positions.unshift({ id: eventKey, span: eventTime });
    for (let i = 0; i < positions.length; i++) {
      const left = positions[i];
      for (let j = i + 1; j < positions.length; j++) {
        const right = positions[j];
        if (
          left.span.end <= right.span.start ||
          right.span.end <= left.span.start
        )
          conflicts.push({ eventId: event.id, left, right });
      }
    }
    if (eventTime) continue;
    // 一つの出来事が全場面の間に起きられるのは共通部分だけ。
    const start = Math.max(...positions.map(({ span }) => span.start));
    const end = Math.min(...positions.map(({ span }) => span.end));
    if (start < end)
      borrowed.set(eventKey, {
        span: { start, end },
        sources: positions.map(({ id }) => id),
      });
  }
  return { during, borrowed, conflicts };
}
