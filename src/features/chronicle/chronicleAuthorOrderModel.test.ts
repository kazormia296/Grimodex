import { describe, expect, it } from "vitest";
import {
  authorOrderEndKey,
  authorOrderRegistrations,
  authorOrderSeen,
  parseAuthorOrderEndKey,
  sameAuthorOrderChronology,
  type AuthorOrderInputs,
} from "./chronicleAuthorOrderModel";

const scene: AuthorOrderInputs["scenes"][number] = {
  sceneId: "s",
  storyTimeOrder: "a0",
  chronicleStartTime: 10,
  chronicleStartMinute: null,
  chronicleStartGranularity: "day",
  chronicleEndTime: null,
  chronicleEndMinute: null,
  chronicleEndGranularity: "none",
  chroniclePrecision: "exact",
  queryIdentity: null,
  version: 4,
  updatedAt: "2026-12-30",
};
const event: AuthorOrderInputs["events"][number] = {
  eventId: "e",
  ordinal: "a0",
  startTime: 20,
  startMinute: null,
  startGranularity: "day",
  endTime: null,
  endMinute: null,
  endGranularity: "none",
  precision: "exact",
  linkedSceneIds: [],
  version: 7,
  createdAt: "",
  updatedAt: "",
};
const inputs: AuthorOrderInputs = {
  projectId: "p",
  scenes: [scene],
  events: [event],
  calendar: null,
};
const sceneEnd = { kind: "scene", sceneId: "s" } as const;
const eventEnd = { kind: "event", eventId: "e" } as const;

describe("前後の登録の端", () => {
  it("選択欄の値は種類と id を往復する", () => {
    for (const end of [sceneEnd, eventEnd]) {
      expect(parseAuthorOrderEndKey(authorOrderEndKey(end))).toEqual(end);
    }
    expect(parseAuthorOrderEndKey("")).toBeNull();
    expect(parseAuthorOrderEndKey("scene:")).toBeNull();
    expect(parseAuthorOrderEndKey("other:x")).toBeNull();
  });

  it("出来事は版、場面は書き込み側と同じ 10 欄を照合の値にする", () => {
    expect(authorOrderSeen(inputs, eventEnd)).toBe(7);
    const seen = authorOrderSeen(inputs, sceneEnd);
    expect(Object.keys(seen as object).sort()).toEqual(
      [
        "chronicleEndGranularity",
        "chronicleEndMinute",
        "chronicleEndTime",
        "chroniclePrecision",
        "chronicleStartGranularity",
        "chronicleStartMinute",
        "chronicleStartTime",
        "queryIdentity",
        "storyTimeOrder",
        "version",
      ].sort(),
    );
    expect(
      authorOrderSeen(inputs, { kind: "scene", sceneId: "gone" }),
    ).toBeNull();
    expect(
      authorOrderSeen(inputs, { kind: "event", eventId: "gone" }),
    ).toBeNull();
  });

  it("版だけの違いは同じとみなし、日付や時間軸の違いと消えた端は止める", () => {
    const bumped = {
      ...inputs,
      scenes: [{ ...scene, version: 9, updatedAt: "later" }],
      events: [{ ...event, version: 9 }],
    };
    expect(sameAuthorOrderChronology(inputs, bumped, sceneEnd)).toBe(true);
    expect(sameAuthorOrderChronology(inputs, bumped, eventEnd)).toBe(true);
    const moved = {
      ...inputs,
      scenes: [{ ...scene, storyTimeOrder: "a1" }],
      events: [{ ...event, startTime: 21 }],
    };
    expect(sameAuthorOrderChronology(inputs, moved, sceneEnd)).toBe(false);
    expect(sameAuthorOrderChronology(inputs, moved, eventEnd)).toBe(false);
    const rescoped = {
      ...inputs,
      scenes: [
        {
          ...scene,
          queryIdentity: {
            timeline: { kind: "any" as const },
            worldline: { kind: "any" as const },
            narrativeLayer: { kind: "any" as const },
          },
        },
      ],
    };
    expect(sameAuthorOrderChronology(inputs, rescoped, sceneEnd)).toBe(false);
    const removed = { ...inputs, scenes: [], events: [] };
    expect(sameAuthorOrderChronology(inputs, removed, sceneEnd)).toBe(false);
    expect(sameAuthorOrderChronology(inputs, removed, eventEnd)).toBe(false);
  });

  it("一覧の順を段組みの登録の順にする", () => {
    expect(
      authorOrderRegistrations([
        {
          orderId: "o1",
          before: eventEnd,
          after: sceneEnd,
          rowVersion: 0,
          seen: { before: 7, after: null },
        },
        {
          orderId: "o2",
          before: sceneEnd,
          after: eventEnd,
          rowVersion: 0,
          seen: { before: null, after: 7 },
        },
      ]),
    ).toEqual([
      { id: "o1", beforeId: "e", afterId: "s", createdOrder: 0 },
      { id: "o2", beforeId: "s", afterId: "e", createdOrder: 1 },
    ]);
  });
});
