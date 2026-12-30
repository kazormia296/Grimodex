import type { ChronicleLayoutRegistration } from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";
import type {
  AuthorOrderEnd,
  AuthorOrderRow,
} from "@/lib/chronicleAuthorOrders";
import type { ChronicleTemporalView } from "./useChronicleTemporalInputs";

export type AuthorOrderInputs = NonNullable<ChronicleTemporalView["inputs"]>;

export function authorOrderEndId(end: AuthorOrderEnd): string {
  return end.kind === "scene" ? end.sceneId : end.eventId;
}

/** 選択欄の値。場面と出来事の id が同じでも取り違えない。 */
export function authorOrderEndKey(end: AuthorOrderEnd): string {
  return `${end.kind}:${authorOrderEndId(end)}`;
}

export function parseAuthorOrderEndKey(key: string): AuthorOrderEnd | null {
  const split = key.indexOf(":");
  const kind = key.slice(0, split);
  const id = key.slice(split + 1);
  if (!id) return null;
  if (kind === "scene") return { kind, sceneId: id };
  if (kind === "event") return { kind, eventId: id };
  return null;
}

/**
 * 登録の照合に使う、端の今の値。場面は書き込み側と同じ 10 欄、出来事は版だけ。
 * 端が読み取りに無ければ null。
 */
export function authorOrderSeen(
  inputs: AuthorOrderInputs,
  end: AuthorOrderEnd,
) {
  if (end.kind === "event") {
    return (
      inputs.events.find(({ eventId }) => eventId === end.eventId)?.version ??
      null
    );
  }
  const scene = inputs.scenes.find(({ sceneId }) => sceneId === end.sceneId);
  if (!scene) return null;
  return {
    version: scene.version,
    storyTimeOrder: scene.storyTimeOrder,
    chronicleStartTime: scene.chronicleStartTime,
    chronicleStartMinute: scene.chronicleStartMinute,
    chronicleStartGranularity: scene.chronicleStartGranularity,
    chronicleEndTime: scene.chronicleEndTime,
    chronicleEndMinute: scene.chronicleEndMinute,
    chronicleEndGranularity: scene.chronicleEndGranularity,
    chroniclePrecision: scene.chroniclePrecision,
    queryIdentity: scene.queryIdentity,
  };
}

/** 版のほかの、前後の判断に関わる値。端が無ければ null。 */
function chronology(inputs: AuthorOrderInputs, end: AuthorOrderEnd) {
  if (end.kind === "event") {
    const event = inputs.events.find(({ eventId }) => eventId === end.eventId);
    return event
      ? JSON.stringify([
          event.startTime,
          event.startMinute,
          event.startGranularity,
          event.endTime,
          event.endMinute,
          event.endGranularity,
          event.precision,
        ])
      : null;
  }
  const seen = authorOrderSeen(inputs, end);
  if (!seen || typeof seen === "number") return null;
  const { version: _version, ...values } = seen;
  return JSON.stringify(values);
}

/**
 * 画面に出している値と、登録の直前に読んだ値が、版のほかは同じか。
 * 本文の保存などで版だけが進むことは多いので、版の違いは登録を止めない。
 */
export function sameAuthorOrderChronology(
  shown: AuthorOrderInputs,
  latest: AuthorOrderInputs,
  end: AuthorOrderEnd,
): boolean {
  const value = chronology(latest, end);
  return value !== null && value === chronology(shown, end);
}

/** 一覧の順（作成の古い順）を、段組みの登録の順にする。 */
export function authorOrderRegistrations(
  orders: readonly AuthorOrderRow[],
): ChronicleLayoutRegistration[] {
  return orders.map((order, createdOrder) => ({
    id: order.orderId,
    beforeId: authorOrderEndId(order.before),
    afterId: authorOrderEndId(order.after),
    createdOrder,
  }));
}
