import { describe, it, expect } from "vitest";
import {
  deriveChronicleSnapshot,
  deriveChronicleSnapshotWithRefs,
  renderChronicleSnapshot,
  pickSnapshotCharacters,
  assembleChronicleSnapshotText,
  type ChronicleSnapshotInput,
} from "./chronicleSnapshot";
import type { ChronicleAnchor } from "./resolveSceneAnchor";
import type { EventRow, EventRelationRow } from "./api";
import type { ChronicleCalendar } from "./chronicleTime";
import { countTokens } from "@/features/chat/contextBuilder";

function mkEvent(p: Partial<EventRow> & { id: string }): EventRow {
  return {
    id: p.id,
    projectId: p.projectId ?? "p1",
    title: p.title ?? p.id,
    note: p.note ?? null,
    detail: p.detail ?? null,
    ordinal: p.ordinal ?? "a0",
    primaryCodexId: p.primaryCodexId ?? null,
    locationCodexId: p.locationCodexId ?? null,
    startTime: p.startTime ?? null,
    endTime: p.endTime ?? null,
    startMinute: p.startMinute ?? null,
    endMinute: p.endMinute ?? null,
    startGranularity:
      p.startGranularity ?? (p.startTime == null ? "none" : "day"),
    endGranularity: p.endGranularity ?? "none",
    precision: p.precision ?? "exact",
    kind: p.kind ?? "generic",
    secret: p.secret ?? false,
    revealSceneId: p.revealSceneId ?? null,
    laneGroup: p.laneGroup ?? null,
    version: p.version ?? 0,
    createdAt: "",
    updatedAt: "",
  };
}

const CAL: ChronicleCalendar = {
  daysPerYear: 360,
  seasonBoundaries: [
    { name: "春", startDayOfYear: 0 },
    { name: "夏", startDayOfYear: 90 },
    { name: "秋", startDayOfYear: 180 },
    { name: "冬", startDayOfYear: 270 },
  ],
};

function input(
  over: Partial<ChronicleSnapshotInput> & { anchor: ChronicleAnchor },
): ChronicleSnapshotInput {
  return {
    anchor: over.anchor,
    sceneId: over.sceneId,
    events: over.events ?? [],
    participants: over.participants ?? [],
    relations: over.relations ?? [],
    sceneEvents: over.sceneEvents ?? [],
    calendar: over.calendar ?? null,
    characterIds: over.characterIds ?? [],
    codexNames: over.codexNames ?? new Map(),
    revealSceneView: over.revealSceneView,
  };
}

const stamped = (
  ordinal: string,
  startTime: number | null,
  precision: ChronicleAnchor["precision"] = "exact",
  startMinute: number | null = null,
  startGranularity: string = startTime == null ? "none" : "day",
): ChronicleAnchor => ({
  ordinal,
  startTime,
  startMinute,
  startGranularity,
  precision,
  source: "stamped",
});

describe("deriveChronicleSnapshot — character state", () => {
  it("alive: 誕生済み・死亡前 → alive ＋ 年齢算出", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 720),
        events: [
          mkEvent({
            id: "b",
            kind: "birth",
            primaryCodexId: "c1",
            startTime: 0,
            ordinal: "a0",
          }),
        ],
        calendar: CAL,
        characterIds: ["c1"],
        codexNames: new Map([["c1", "アリス"]]),
      }),
    );
    expect(snap.characters).toEqual([
      {
        codexId: "c1",
        name: "アリス",
        status: "alive",
        age: 2,
        location: null,
      },
    ]);
  });

  it("dead: 死亡 event が anchor 以前 → dead ＋ 死亡時年齢", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", 720),
        events: [
          mkEvent({
            id: "b",
            kind: "birth",
            primaryCodexId: "c1",
            startTime: 0,
            ordinal: "a0",
          }),
          mkEvent({
            id: "d",
            kind: "death",
            primaryCodexId: "c1",
            startTime: 360,
            ordinal: "a3",
          }),
        ],
        calendar: CAL,
        characterIds: ["c1"],
        codexNames: new Map([["c1", "ボブ"]]),
      }),
    );
    expect(snap.characters[0].status).toBe("dead");
    expect(snap.characters[0].age).toBe(1); // 死亡時 (360-0)/360
  });

  it("unborn: 誕生が anchor より後 → unborn", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a1", 100),
        events: [
          mkEvent({
            id: "b",
            kind: "birth",
            primaryCodexId: "c1",
            startTime: 500,
            ordinal: "a9",
          }),
        ],
        calendar: CAL,
        characterIds: ["c1"],
        codexNames: new Map([["c1", "未来子"]]),
      }),
    );
    expect(snap.characters[0].status).toBe("unborn");
    expect(snap.characters[0].age).toBeNull();
  });

  it("unknown: birth が無い or anchor.startTime=null → unknown・age=null", () => {
    const noBirth = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 720),
        events: [],
        calendar: CAL,
        characterIds: ["c1"],
        codexNames: new Map([["c1", "謎"]]),
      }),
    );
    expect(noBirth.characters[0].status).toBe("unknown");
    expect(noBirth.characters[0].age).toBeNull();

    const noTime = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", null),
        events: [
          mkEvent({
            id: "b",
            kind: "birth",
            primaryCodexId: "c1",
            startTime: 0,
          }),
        ],
        calendar: CAL,
        characterIds: ["c1"],
        codexNames: new Map([["c1", "謎"]]),
      }),
    );
    expect(noTime.characters[0].status).toBe("unknown");
  });

  it("age=null: calendar 未設定なら年齢不明だが生死は出る", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 720),
        events: [
          mkEvent({
            id: "b",
            kind: "birth",
            primaryCodexId: "c1",
            startTime: 0,
          }),
        ],
        calendar: null,
        characterIds: ["c1"],
        codexNames: new Map([["c1", "アリス"]]),
      }),
    );
    expect(snap.characters[0].status).toBe("alive");
    expect(snap.characters[0].age).toBeNull();
  });
});

it("C5: unknown births stay unknown; uncertain deaths make status unknown", () => {
  const birth = mkEvent({
    id: "birth",
    kind: "birth",
    primaryCodexId: "c1",
    startTime: 0,
  });
  const death = mkEvent({
    id: "death",
    kind: "death",
    primaryCodexId: "c1",
    startTime: 360,
    precision: "unknown",
  });
  const state = (events: EventRow[]) =>
    deriveChronicleSnapshot(
      input({
        anchor: stamped("a0", 360),
        calendar: CAL,
        characterIds: ["c1"],
        events,
      }),
    ).characters[0];
  expect(state([birth, death])).toMatchObject({ status: "unknown", age: 1 });
  expect(state([{ ...birth, precision: "unknown" }, death])).toMatchObject({
    status: "unknown",
    age: null,
  });
});

describe("deriveChronicleSnapshot — location", () => {
  it("最後に判明する居場所: location 付き event のうち 日時が現在地以前・同時 の最新", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 5),
        events: [
          mkEvent({
            id: "e1",
            primaryCodexId: "c1",
            locationCodexId: "loc1",
            startTime: 1,
            ordinal: "a1",
          }),
          mkEvent({
            id: "e2",
            primaryCodexId: "c1",
            locationCodexId: "loc2",
            startTime: 4,
            ordinal: "a4",
          }),
          mkEvent({
            id: "e3",
            primaryCodexId: "c1",
            locationCodexId: "loc3",
            startTime: 8,
            ordinal: "a8",
          }), // anchor 超
        ],
        characterIds: ["c1"],
        codexNames: new Map([
          ["c1", "アリス"],
          ["loc1", "村"],
          ["loc2", "城"],
          ["loc3", "未来都市"],
        ]),
      }),
    );
    expect(snap.characters[0].location).toBe("城"); // a4 が anchor 以前で最新
  });

  it.each([true, false])(
    "最新の所在地と ID を同じ選定から得て、名前がなければ以前の場所に戻らない（名前あり: %s）",
    (named) => {
      const codexNames = new Map([["old", "城"]]);
      if (named) codexNames.set("latest", "城");
      const { snapshot, locationCodexIds } = deriveChronicleSnapshotWithRefs(
        input({
          anchor: stamped("a5", 5),
          events: [
            mkEvent({
              id: "e1",
              primaryCodexId: "c1",
              locationCodexId: "old",
              startTime: 1,
            }),
            mkEvent({ id: "e2", locationCodexId: "latest", startTime: 4 }),
          ],
          participants: [{ eventId: "e2", codexEntryId: "c1", role: null }],
          characterIds: ["c1"],
          codexNames,
        }),
      );
      expect(snapshot.characters[0].location).toBe(named ? "城" : null);
      expect(locationCodexIds).toEqual(named ? ["latest"] : []);
    },
  );

  it("participant としての関与でも居場所を拾う", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 5),
        events: [
          mkEvent({
            id: "e1",
            primaryCodexId: "cOther",
            locationCodexId: "loc1",
            startTime: 2,
            ordinal: "a2",
          }),
        ],
        participants: [{ eventId: "e1", codexEntryId: "c1", role: null }],
        characterIds: ["c1"],
        codexNames: new Map([
          ["c1", "アリス"],
          ["loc1", "戦場"],
        ]),
      }),
    );
    expect(snap.characters[0].location).toBe("戦場");
  });
});

describe("deriveChronicleSnapshot — recent events", () => {
  it("日時が現在地以前・同時 降順 K=8、birth/death は除外（state へ畳む）", () => {
    const events = [
      mkEvent({ id: "g1", title: "戴冠", startTime: 1, ordinal: "a1" }),
      mkEvent({ id: "g2", title: "戦争", startTime: 3, ordinal: "a3" }),
      mkEvent({
        id: "b1",
        title: "誕生",
        kind: "birth",
        primaryCodexId: "c1",
        startTime: 0,
        ordinal: "a2",
      }),
      mkEvent({ id: "future", title: "未来", startTime: 9, ordinal: "a9" }),
    ];
    const snap = deriveChronicleSnapshot(
      input({ anchor: stamped("a5", 5), events, characterIds: [] }),
    );
    expect(snap.recentEvents.map((e) => e.title)).toEqual(["戦争", "戴冠"]);
  });

  it("K=8 で打ち切る", () => {
    const events = Array.from({ length: 12 }, (_, i) =>
      mkEvent({ id: `e${i}`, title: `E${i}`, startTime: i, ordinal: `a${i}` }),
    );
    const snap = deriveChronicleSnapshot(
      input({ anchor: stamped("a9", 9), events, characterIds: [] }),
    );
    expect(snap.recentEvents.length).toBe(8);
  });
});

describe("deriveChronicleSnapshot — relTime（アンカーからの相対時間）", () => {
  const dated = (id: string, ordinal: string, startTime: number | null) =>
    mkEvent({ id, title: id, ordinal, startTime, startGranularity: "day" });

  it("recentEvents に相対時間ラベルを付す（暦＋日付付きアンカー）", () => {
    const events = [
      dated("same", "a1", 7200), // 同日
      dated("long", "a2", 100), // delta 7100 → 約20年前
      mkEvent({ id: "nodate", title: "nodate", ordinal: "a3" }), // startTime null
    ];
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", 7200, "exact", null, "day"),
        events,
        calendar: CAL,
        characterIds: [],
      }),
    );
    // 日付なしは不明。同日を先に並べる。
    expect(snap.recentEvents.map((e) => e.relTime)).toEqual([
      "同日",
      "約20年前",
    ]);
  });

  it("暦なしでは relTime=null（省略）", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", 7200, "exact", null, "day"),
        events: [dated("e", "a1", 100)],
        calendar: null,
        characterIds: [],
      }),
    );
    expect(snap.recentEvents[0].relTime).toBeNull();
  });

  it("アンカーに startTime が無ければ 直近の出来事は空", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", null),
        events: [dated("e", "a1", 100)],
        calendar: CAL,
        characterIds: [],
      }),
    );
    expect(snap.recentEvents).toEqual([]);
  });

  it("precision approx / 粗い粒度は「約」付き日表記", () => {
    const ev = mkEvent({
      id: "e",
      title: "e",
      ordinal: "a1",
      startTime: 7170, // delta 30
      startGranularity: "day",
      precision: "approx",
    });
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", 7200, "exact", null, "day"),
        events: [ev],
        calendar: CAL,
        characterIds: [],
      }),
    );
    expect(snap.recentEvents[0].relTime).toBe("約30日前");
  });

  it("offpage にも相対時間ラベルを付す", () => {
    const events = [
      dated("off", "a1", 100), // 未 stamp → offpage、delta 7100 → 約20年前
    ];
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", 7200, "exact", null, "day"),
        events,
        sceneEvents: [],
        calendar: CAL,
        characterIds: [],
      }),
    );
    expect(snap.offpage[0].relTime).toBe("約20年前");
  });
});

describe("deriveChronicleSnapshot — unresolved causal", () => {
  it("原因<=anchor かつ 結果>anchor の因果のみ拾う", () => {
    const events = [
      mkEvent({
        id: "cause",
        title: "毒を盛る",
        precision: "approx",
        startTime: 2,
        ordinal: "a2",
      }),
      mkEvent({
        id: "effect",
        title: "王の死",
        precision: "unknown",
        startTime: 8,
        ordinal: "a8",
      }),
      mkEvent({
        id: "done",
        title: "既済因果結果",
        startTime: 3,
        ordinal: "a3",
      }),
      mkEvent({
        id: "doneCause",
        title: "既済因果原因",
        startTime: 1,
        ordinal: "a1",
      }),
    ];
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 5),
        events,
        relations: [
          { causeId: "cause", effectId: "effect" }, // a2<=a5, a8>a5 → 未回収
          { causeId: "doneCause", effectId: "done" }, // 両方<=a5 → 回収済み
        ] as EventRelationRow[],
        characterIds: [],
      }),
    );
    expect(snap.unresolvedCausal).toEqual([
      {
        causeTitle: "毒を盛る",
        effectTitle: "王の死",
        causePrecision: "approx",
        effectPrecision: "unknown",
      },
    ]);
    expect(renderChronicleSnapshot(snap, "ja")).toContain(
      "「毒を盛る（日付はおおよそ）」→ いずれ「王の死（日付は不確実）」",
    );
    expect(renderChronicleSnapshot(snap, "en")).toContain(
      '"毒を盛る (date approximate)" → will lead to "王の死 (date uncertain)"',
    );
  });
});

describe("deriveChronicleSnapshot — offpage (D1)", () => {
  it("回想のほかに描写の場面がある出来事は承認直後から本文未描写の背景に入らない", () => {
    const event = mkEvent({ id: "fire", title: "点火", startTime: 1 });
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 5),
        events: [event],
        sceneEvents: [
          { sceneId: "B", eventId: event.id, kind: "touch" },
          { sceneId: "A", eventId: event.id, kind: "unclassified" },
        ],
      }),
    );
    expect(snap.offpage).toEqual([]);
    expect(renderChronicleSnapshot(snap, "ja")).not.toContain(
      "本文未描写の背景:",
    );
  });

  it("触れるだけの既知の出来事を含め、描く・未分類が混ざるものと未来は除く", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 5),
        events: ["touch", "draw", "unclassified", "future"].map((id, i) =>
          mkEvent({
            id,
            title: id,
            startTime: i === 3 ? 6 : i,
            ordinal: `a${i === 3 ? 6 : i}`,
          }),
        ),
        sceneEvents: [
          { sceneId: "s1", eventId: "touch", kind: "touch" },
          { sceneId: "s2", eventId: "touch", kind: "touch" },
          { sceneId: "s1", eventId: "draw", kind: "touch" },
          { sceneId: "s2", eventId: "draw", kind: "draw" },
          { sceneId: "s1", eventId: "unclassified", kind: "unclassified" },
          { sceneId: "s1", eventId: "future", kind: "touch" },
        ],
      }),
    );
    expect(snap.offpage.map((e) => e.eventId)).toEqual(["touch"]);
  });

  it("未 stamp event を kind 優先・日付降順で最大3件", () => {
    const events = [
      mkEvent({ id: "on", title: "オンページ", startTime: 1, ordinal: "a1" }),
      mkEvent({ id: "off1", title: "古い戦争", startTime: 2, ordinal: "a2" }),
      mkEvent({
        id: "off2",
        title: "ある誕生",
        kind: "birth",
        primaryCodexId: "z",
        startTime: 0,
        ordinal: "a3",
      }),
      mkEvent({ id: "off3", title: "別の事件", startTime: 4, ordinal: "a4" }),
      mkEvent({ id: "off4", title: "さらに事件", startTime: 0, ordinal: "a0" }),
    ];
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 5),
        events,
        sceneEvents: [{ sceneId: "s1", eventId: "on" }], // on のみ stamp 済
        characterIds: [],
      }),
    );
    // birth(off2) 優先 → 残りは 日付降順(off3 a4, off1 a2) で計3件
    expect(snap.offpage.map((e) => e.title)).toEqual([
      "ある誕生",
      "別の事件",
      "古い戦争",
    ]);
  });
});

describe("deriveChronicleSnapshot — none mode", () => {
  it("source=none は offpage のみ（全 event 対象）、recent/causal は空", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: {
          ordinal: "",
          startTime: null,
          startMinute: null,
          startGranularity: "none",
          precision: null,
          source: "none",
        },
        events: [
          mkEvent({ id: "e1", title: "背景A", startTime: 1, ordinal: "a1" }),
          mkEvent({ id: "e2", title: "背景B", startTime: 2, ordinal: "a2" }),
        ],
        sceneEvents: [],
        characterIds: [],
      }),
    );
    expect(snap.recentEvents).toEqual([]);
    expect(snap.offpage.map((e) => e.title).sort()).toEqual(["背景A", "背景B"]);
  });
});

describe("deriveChronicleSnapshot — time/season", () => {
  it("startTime があれば季節を出す", () => {
    const snap = deriveChronicleSnapshot(
      input({ anchor: stamped("a5", 100), calendar: CAL, characterIds: [] }),
    );
    expect(snap.time.season).toBe("夏"); // day 100 → 夏(90-)
  });
  it("startTime=null なら season=null", () => {
    const snap = deriveChronicleSnapshot(
      input({ anchor: stamped("a5", null), calendar: CAL, characterIds: [] }),
    );
    expect(snap.time.season).toBeNull();
  });
});

// 月＋開始年つき暦（formattedDate 用）。12ヶ月×30日=360 で CAL と dpy 整合。
const CAL_MONTHS: ChronicleCalendar = {
  daysPerYear: 360,
  startYear: 1000,
  seasonBoundaries: CAL.seasonBoundaries,
  months: Array.from({ length: 12 }, (_, i) => ({
    name: `${i + 1}月`,
    days: 30,
  })),
  weekdayNames: ["日", "月", "火", "水", "木", "金", "土"],
};

it("K4a: overlapping spans count and a linked later event still contributes its character", () => {
  const anchor = stamped("a0", 10);
  const events = [
    mkEvent({
      id: "month",
      startTime: 29,
      startGranularity: "month",
      primaryCodexId: "m",
    }),
    mkEvent({
      id: "year",
      startTime: 359,
      startGranularity: "year",
      primaryCodexId: "y",
    }),
    mkEvent({
      id: "linked",
      startTime: 60,
      primaryCodexId: "l",
      locationCodexId: "place",
    }),
    mkEvent({ id: "later", startTime: 61 }),
    mkEvent({ id: "undated" }),
    mkEvent({
      id: "earlier",
      startTime: 9,
      primaryCodexId: "l",
      locationCodexId: "old-place",
    }),
  ];
  const args = input({
    anchor,
    events,
    calendar: CAL_MONTHS,
    sceneId: "s",
    sceneEvents: [{ sceneId: "s", eventId: "linked" }],
    characterIds: ["l"],
    codexNames: new Map([
      ["place", "城"],
      ["old-place", "村"],
    ]),
    relations: [
      { causeId: "linked", effectId: "later" },
      { causeId: "month", effectId: "linked" },
      { causeId: "month", effectId: "undated" },
    ],
  });
  const snapshot = deriveChronicleSnapshot(args);
  expect(snapshot.recentEvents.map((e) => e.eventId)).toEqual([
    "earlier",
    "year",
    "month",
  ]);
  expect(snapshot.offpage.map((e) => e.eventId)).toEqual([
    "earlier",
    "year",
    "month",
  ]);
  expect(snapshot.characters[0].location).toBe("村");
  expect(pickSnapshotCharacters(args)).toEqual(["l", "y", "m"]);
  expect(snapshot.unresolvedCausal).toEqual([]);
});

describe("deriveChronicleSnapshot — formattedDate", () => {
  it("暦＋粒度(time)＋startTime が揃うと整形済み日付を出す（ja）", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 96212, "exact", 540, "time"),
        calendar: CAL_MONTHS,
        characterIds: [],
      }),
      "ja",
    );
    // 1000 + floor(96212/360)=1267年, dayOfYear 92 → 4月3日, 540分 → 09:00
    expect(snap.time.formattedDate).toBe("1267年4月3日 09:00");
  });

  it("粒度 day は時刻を付けない", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 96212, "exact", 540, "day"),
        calendar: CAL_MONTHS,
        characterIds: [],
      }),
      "ja",
    );
    expect(snap.time.formattedDate).toBe("1267年4月3日");
  });

  it("lang=en は英語整形", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 96212, "exact", 540, "time"),
        calendar: CAL_MONTHS,
        characterIds: [],
      }),
      "en",
    );
    expect(snap.time.formattedDate).toBe("4月 3, 1267 09:00");
  });

  it("粒度 none は formattedDate=null", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 96212, "exact", null, "none"),
        calendar: CAL_MONTHS,
        characterIds: [],
      }),
      "ja",
    );
    expect(snap.time.formattedDate).toBeNull();
  });

  it("暦未設定なら formattedDate=null", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 96212, "exact", 540, "time"),
        calendar: null,
        characterIds: [],
      }),
      "ja",
    );
    expect(snap.time.formattedDate).toBeNull();
  });

  it("startTime=null なら formattedDate=null", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", null, "exact", 540, "time"),
        calendar: CAL_MONTHS,
        characterIds: [],
      }),
      "ja",
    );
    expect(snap.time.formattedDate).toBeNull();
  });

  it("既定 lang（引数省略）は ja 整形", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 96212, "exact", 540, "time"),
        calendar: CAL_MONTHS,
        characterIds: [],
      }),
    );
    expect(snap.time.formattedDate).toBe("1267年4月3日 09:00");
  });

  it("render の時刻行は formattedDate を載せる（ja）", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 96212, "exact", 540, "time"),
        calendar: CAL_MONTHS,
        characterIds: [],
      }),
      "ja",
    );
    const text = renderChronicleSnapshot(snap, "ja");
    expect(text).toContain("作中時刻: 1267年4月3日 09:00");
  });
});

describe("renderChronicleSnapshot", () => {
  it("renders reveal guidance first and keeps the marker in both languages", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a1", 1),
        events: [
          mkEvent({
            id: "secret-event",
            title: "毒殺の真相",
            note: "王宮で起きた",
            precision: "unknown",
            startTime: 0,
            ordinal: "a0",
            revealSceneId: "s2",
          }),
        ],
        revealSceneView: {
          nodes: [
            { id: "s1", title: "第一章" },
            { id: "s2", title: "第二章" },
          ],
          currentSceneId: "s1",
          readingOrder: new Map([
            ["s1", 0],
            ["s2", 1],
          ]),
        },
        characterIds: [],
      }),
    );

    const ja = renderChronicleSnapshot(snap, "ja");
    expect(ja.split("\n")[0]).toBe(
      "まだ明かされていない出来事は、本文で、読者が知っていることとして書かない。",
    );
    expect(ja).toContain(
      "- 毒殺の真相（王宮で起きた）（日付は不確実）（読者にはまだ明かされていない）",
    );
    const en = renderChronicleSnapshot(snap, "en");
    expect(en).toContain(
      "Do not write events not yet revealed to readers as if readers already knew them.",
    );
    expect(en).toContain(
      "- 毒殺の真相（王宮で起きた） (date uncertain) (not yet revealed to readers)",
    );
  });

  it("人物名・出来事を含む本文を返す（ja）", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 100),
        events: [
          mkEvent({
            id: "b",
            kind: "birth",
            primaryCodexId: "c1",
            startTime: 0,
            ordinal: "a0",
          }),
          mkEvent({ id: "g", title: "戴冠式", startTime: 3, ordinal: "a3" }),
        ],
        calendar: CAL,
        characterIds: ["c1"],
        codexNames: new Map([["c1", "アリス"]]),
      }),
    );
    const text = renderChronicleSnapshot(snap, "ja");
    expect(text).toContain("アリス");
    expect(text).toContain("戴冠式");
  });

  it("確度 approx/unknown は時刻行に確度注記を付す（ja）", () => {
    const approx = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 100, "approx"),
        events: [],
        calendar: CAL,
        characterIds: [],
      }),
    );
    expect(renderChronicleSnapshot(approx, "ja")).toContain("日付はおおよそ");
    const unknown = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 100, "unknown"),
        events: [],
        calendar: CAL,
        characterIds: [],
      }),
    );
    expect(renderChronicleSnapshot(unknown, "ja")).toContain("日付は不確実");
    // exact は注記なし。
    const exact = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 100, "exact"),
        events: [],
        calendar: CAL,
        characterIds: [],
      }),
    );
    expect(renderChronicleSnapshot(exact, "ja")).not.toContain("日付は");
  });

  it("none モードはオフページ背景のみを描画", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: {
          ordinal: "",
          startTime: null,
          startMinute: null,
          startGranularity: "none",
          precision: null,
          source: "none",
        },
        events: [
          mkEvent({ id: "e1", title: "古の大戦", startTime: 1, ordinal: "a1" }),
        ],
        characterIds: [],
      }),
    );
    const text = renderChronicleSnapshot(snap, "ja");
    expect(text).toContain("古の大戦");
  });

  it("英語 lang でも描画できる", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a5", 5),
        events: [
          mkEvent({
            id: "g",
            title: "Coronation",
            startTime: 1,
            ordinal: "a1",
          }),
        ],
        characterIds: [],
      }),
    );
    const text = renderChronicleSnapshot(snap, "en");
    expect(text).toContain("Coronation");
  });

  it("トークン上限: 大量入力でも render は ≤600 トークン", () => {
    const events = Array.from({ length: 40 }, (_, i) =>
      mkEvent({
        id: `e${i}`,
        title: `非常に長い出来事のタイトル番号${i}`.repeat(3),
        note: "詳細な脚注テキスト".repeat(20),
        startTime: i,
        ordinal: `a${i}`,
      }),
    );
    const characterIds = Array.from({ length: 20 }, (_, i) => `c${i}`);
    const codexNames = new Map(characterIds.map((id) => [id, `登場人物${id}`]));
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("z9", 100),
        events,
        calendar: CAL,
        characterIds,
        codexNames,
      }),
    );
    const text = renderChronicleSnapshot(snap, "ja");
    expect(countTokens(text)).toBeLessThanOrEqual(600);
  });

  it("relTime を出来事行に描画する（note の前・括弧付き）", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", 7200, "exact", null, "day"),
        events: [
          mkEvent({
            id: "e1",
            title: "戴冠",
            ordinal: "a1",
            startTime: 7200,
            startGranularity: "day",
          }),
          mkEvent({
            id: "e2",
            title: "昔の戦",
            ordinal: "a2",
            startTime: 100,
            startGranularity: "day",
          }),
        ],
        calendar: CAL,
        characterIds: [],
      }),
    );
    const text = renderChronicleSnapshot(snap, "ja");
    expect(text).toContain("戴冠（同日）");
    expect(text).toContain("昔の戦（約20年前）");
  });

  it("予算圧迫で note が落ちても relTime は残る（note より後に削る）", () => {
    // 長いタイトル（TITLE_CAP=40）＋note で level 1（note 付き）を 600 超にし、
    // note を落とした縮約段（相対時間は維持）へ落とす。dates を持つ最小段
    // （recent:3/offpage:0）は常に 600 以下に収まるので relTime は必ず生き残る。
    const events = Array.from({ length: 8 }, (_, i) =>
      mkEvent({
        id: `e${i}`,
        title: `作中で起きた極めて重要で長大な出来事の詳細なタイトル記述テキスト${i}`,
        note: "詳細な脚注テキスト".repeat(20),
        ordinal: `a${i}`,
        startTime: 100 + i, // アンカー 7200 から見て 約20年前
        startGranularity: "day",
        ...(i === 7
          ? { revealSceneId: "s2", precision: "approx" as const }
          : {}),
      }),
    );
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a9", 7200, "exact", null, "day"),
        events,
        calendar: CAL,
        characterIds: [],
        revealSceneView: {
          nodes: [
            { id: "s1", title: "第一章" },
            { id: "s2", title: "第二章" },
          ],
          currentSceneId: "s1",
          readingOrder: new Map([
            ["s1", 0],
            ["s2", 1],
          ]),
        },
      }),
    );
    const text = renderChronicleSnapshot(snap, "ja");
    // note は予算縮約で落ちる
    expect(text).not.toContain("詳細な脚注テキスト");
    // relTime は残る（note より生存優先度が高い）
    expect(text).toContain("約20年前");
    expect(text).toContain(
      "（約20年前）（日付はおおよそ）（読者にはまだ明かされていない）",
    );
  });
});

describe("chronicle reveal marks in snapshots", () => {
  it("marks included event rows, leaves causal titles alone, and omits unavailable scenes", () => {
    const snap = deriveChronicleSnapshot(
      input({
        anchor: stamped("a0", 0),
        events: [
          mkEvent({
            id: "recent",
            title: "過去の出来事",
            startTime: 0,
            ordinal: "a0",
            revealSceneId: "s2",
          }),
          mkEvent({
            id: "background",
            title: "本文未描写",
            startTime: 0,
            ordinal: "a0",
            kind: "birth",
            revealSceneId: "archived",
          }),
          mkEvent({
            id: "future",
            title: "未来の出来事",
            startTime: 1,
            ordinal: "a1",
            revealSceneId: "s2",
          }),
        ],
        sceneEvents: [{ sceneId: "s1", eventId: "recent" }],
        relations: [{ causeId: "recent", effectId: "future" }],
        revealSceneView: {
          nodes: [
            { id: "s1", title: "第一章" },
            { id: "s2", title: "第二章" },
          ],
          currentSceneId: "s1",
          readingOrder: new Map([
            ["s1", 0],
            ["s2", 1],
          ]),
        },
        characterIds: [],
      }),
    );

    expect(snap.recentEvents[0]?.revealScene).toEqual({
      id: "s2",
      title: "第二章",
      revealedToReader: false,
    });
    expect(Object.hasOwn(snap.offpage[0] ?? {}, "revealScene")).toBe(false);
    expect(snap.unresolvedCausal).toEqual([
      {
        causeTitle: "過去の出来事",
        effectTitle: "未来の出来事",
        causePrecision: "exact",
        effectPrecision: "exact",
      },
    ]);
    expect(JSON.stringify(snap.offpage[0])).not.toContain("revealScene");
  });
});

describe("pickSnapshotCharacters", () => {
  it("none アンカーは空（オフページのみ）", () => {
    const ids = pickSnapshotCharacters({
      anchor: {
        ordinal: "",
        startTime: null,
        startMinute: null,
        startGranularity: "none",
        precision: null,
        source: "none",
      },
      events: [
        mkEvent({
          id: "e1",
          primaryCodexId: "c1",
          startTime: 1,
          ordinal: "a1",
        }),
      ],
      participants: [],
      sceneCodexIds: ["sceneChar"],
    });
    expect(ids).toEqual([]);
  });

  it("sceneCodexIds ＋ 直近イベントの primary/participant を集める", () => {
    const ids = pickSnapshotCharacters({
      anchor: stamped("a5", 5),
      events: [
        mkEvent({
          id: "e1",
          primaryCodexId: "c1",
          startTime: 2,
          ordinal: "a2",
        }),
        mkEvent({
          id: "future",
          primaryCodexId: "cFuture",
          startTime: 9,
          ordinal: "a9",
        }),
      ],
      participants: [{ eventId: "e1", codexEntryId: "c2", role: null }],
      sceneCodexIds: ["sceneChar"],
    });
    expect(new Set(ids)).toEqual(new Set(["sceneChar", "c1", "c2"]));
    expect(ids).not.toContain("cFuture"); // anchor 超のイベントは拾わない
  });

  it("@mention された人物は recent/scene に居なくても必ず含める", () => {
    const ids = pickSnapshotCharacters({
      anchor: stamped("a5", 5),
      events: [
        mkEvent({
          id: "e1",
          primaryCodexId: "c1",
          startTime: 2,
          ordinal: "a2",
        }),
      ],
      participants: [],
      sceneCodexIds: [],
      mentionedCodexIds: ["mentioned"],
    });
    expect(ids).toContain("mentioned");
  });

  it("@mention 人物は cap が一杯でも優先的に残る（最優先 seed）", () => {
    const ids = pickSnapshotCharacters({
      anchor: stamped("a5", 5),
      events: [],
      participants: [],
      sceneCodexIds: ["s1", "s2"],
      mentionedCodexIds: ["mentioned"],
      max: 2,
    });
    expect(ids.length).toBe(2);
    expect(ids).toContain("mentioned"); // mention は cap を超えて捨てられない
  });

  it("none アンカーでは @mention 人物も含めない（D1: オフページのみ）", () => {
    const ids = pickSnapshotCharacters({
      anchor: {
        ordinal: "",
        startTime: null,
        startMinute: null,
        startGranularity: "none",
        precision: null,
        source: "none",
      },
      events: [],
      participants: [],
      sceneCodexIds: [],
      mentionedCodexIds: ["mentioned"],
    });
    expect(ids).toEqual([]);
  });
});

describe("assembleChronicleSnapshotText", () => {
  const sceneDate = {
    id: "s1",
    chronicleStartTime: 20,
    chronicleStartMinute: null,
    chronicleStartGranularity: "day",
    chroniclePrecision: "exact",
  };
  const readingOrder = new Map([
    ["s1", 0],
    ["s2", 1],
  ]);
  const currentSceneHeader = "今の場面に結び付いた出来事:";

  function assembleLinkedEvents(
    events: EventRow[],
    overrides: Partial<
      Parameters<typeof assembleChronicleSnapshotText>[0]
    > = {},
  ) {
    return assembleChronicleSnapshotText({
      sceneId: "s1",
      events,
      participants: [],
      relations: [],
      sceneEvents: events.map(({ id }) => ({ sceneId: "s1", eventId: id })),
      calendar: null,
      readingOrder,
      codexNames: new Map(),
      nodes: [sceneDate],
      lang: "ja",
      ...overrides,
    });
  }

  it("adds only dated, linked later events after the other event sections", () => {
    const title = "題".repeat(40);
    const note = "説明".repeat(15);
    const events = [
      mkEvent({
        id: "Linked",
        title: title + "末尾",
        note: note + "末尾",
        startTime: 21,
        precision: "approx",
        revealSceneId: "s2",
      }),
      mkEvent({ id: "Unlinked", startTime: 21 }),
      mkEvent({ id: "Undated" }),
      mkEvent({ id: "Uncertain", startTime: 22, precision: "unknown" }),
      mkEvent({ id: "Concurrent", startTime: 20 }),
      mkEvent({ id: "Background", startTime: 19 }),
      mkEvent({ id: "Effect", startTime: 23 }),
    ];
    const text = assembleLinkedEvents(events, {
      sceneEvents: ["Linked", "Undated", "Uncertain"].map((eventId) => ({
        sceneId: "s1",
        eventId,
      })),
      relations: [{ causeId: "Background", effectId: "Effect" }],
      revealSceneView: {
        nodes: [{ id: "s2", title: "開示の場面" }],
        currentSceneId: "s1",
        readingOrder,
      },
    });
    expect(text).toBe(
      [
        "まだ明かされていない出来事は、本文で、読者が知っていることとして書かない。",
        "作中時刻: 作中順序のみ（暦未設定）",
        "これまでの主な出来事:",
        "- Background",
        "同じ頃の出来事:",
        "今の場面と同じ頃に進んでいる。前後は決められない。",
        "- Concurrent",
        "未回収の因果:",
        "- 「Background」→ いずれ「Effect」",
        "本文未描写の背景:",
        "- Concurrent",
        "- Background",
        currentSceneHeader,
        `- ${title}…（この場面の日付より後）（${note}…）（日付はおおよそ）（読者にはまだ明かされていない）`,
      ].join("\n"),
    );
  });

  it("preserves the exact summary for same-day and undated links", () => {
    const text = assembleLinkedEvents([
      mkEvent({ id: "Same day", startTime: 20 }),
      mkEvent({ id: "Undated" }),
    ]);
    expect(text).toBe(
      "作中時刻: 作中順序のみ（暦未設定）\nこれまでの主な出来事:\n- Same day",
    );
  });

  it("uses the start date of a scene that crosses midnight", () => {
    const overnight = {
      ...sceneDate,
      chronicleEndTime: 21,
      chronicleEndGranularity: "day",
    };
    const text = assembleLinkedEvents(
      [mkEvent({ id: "Next day", startTime: 21 })],
      {
        nodes: [overnight],
      },
    );
    expect(text).toContain(
      `${currentSceneHeader}\n- Next day（この場面の日付より後）`,
    );
  });

  it.each([
    ["time", 540, "time", 600, true],
    ["day", null, "time", 600, false],
    ["time", 540, "day", null, false],
  ] as const)(
    "classifies a same-day link (scene %s at %s, event %s at %s) as later: %s",
    (sceneGranularity, sceneMinute, eventGranularity, eventMinute, later) => {
      const text = assembleLinkedEvents(
        [
          mkEvent({
            id: "Meeting",
            startTime: 20,
            startGranularity: eventGranularity,
            startMinute: eventMinute,
          }),
        ],
        {
          nodes: [
            {
              ...sceneDate,
              chronicleStartGranularity: sceneGranularity,
              chronicleStartMinute: sceneMinute,
            },
          ],
        },
      );
      expect(text?.split("\n").slice(-2)).toEqual(
        later
          ? [currentSceneHeader, "- Meeting（この場面の日付より後）"]
          : ["これまでの主な出来事:", "- Meeting"],
      );
    },
  );

  it("uses English labels and takes the first four by date, ordinal, and id", () => {
    const text = assembleLinkedEvents(
      [
        mkEvent({ id: "Extra", startTime: 23 }),
        mkEvent({ id: "A", startTime: 22, ordinal: "a1" }),
        mkEvent({ id: "Earliest", startTime: 21 }),
        mkEvent({ id: "C", startTime: 22 }),
        mkEvent({ id: "B", startTime: 22 }),
      ],
      { lang: "en" },
    );
    expect(text).toBe(
      [
        "Story time: narrative order only (no calendar)",
        "Events linked to the current scene:",
        ...["Earliest", "B", "C", "A"].map(
          (title) => `- ${title} (after this scene's date)`,
        ),
      ].join("\n"),
    );
  });

  it("counts the new rows toward the budget and keeps them when dropping notes", () => {
    const note = "説".repeat(30);
    const events = Array.from({ length: 8 }, (_, i) =>
      mkEvent({
        id: `${i}`,
        title: `${i}${"題".repeat(39)}`,
        note,
        startTime: 17 + i,
      }),
    );
    expect(assembleLinkedEvents(events, { sceneEvents: [] })).toContain(note);

    const text = assembleLinkedEvents(events) ?? "";
    expect(countTokens(text)).toBeLessThanOrEqual(600);
    expect(text).not.toContain(note);
    expect(text.split(`${currentSceneHeader}\n`)[1]?.split("\n")).toEqual(
      events.slice(4).map(({ title }) => `- ${title}（この場面の日付より後）`),
    );
  });

  it.each([
    {
      lang: "ja",
      main: "これまでの主な出来事:",
      sameTime: "同じ頃の出来事:",
      intro: "今の場面と同じ頃に進んでいる。前後は決められない。",
      sameDay: "同日",
      unrevealed: "（読者にはまだ明かされていない）",
      guidance:
        "まだ明かされていない出来事は、本文で、読者が知っていることとして書かない。",
    },
    {
      lang: "en",
      main: "Main events so far:",
      sameTime: "Events around the same time:",
      intro:
        "These run around the same time as the current scene; their order cannot be determined.",
      sameDay: "same day",
      unrevealed: " (not yet revealed to readers)",
      guidance:
        "Do not write events not yet revealed to readers as if readers already knew them.",
    },
  ])(
    "splits the same eight selected events and trims concurrent rows first ($lang)",
    ({ lang, main, sameTime, intro, sameDay, unrevealed, guidance }) => {
      const events = [
        mkEvent({
          id: "Concurrent",
          startTime: 20,
          ordinal: "a2",
          revealSceneId: "s2",
        }),
        mkEvent({ id: "Current", startTime: 20, ordinal: "a1" }),
        mkEvent({ id: "Future", startTime: 21 }),
        mkEvent({ id: "Undated" }),
        ...Array.from({ length: 8 }, (_, i) =>
          mkEvent({ id: `Past${i + 1}`, startTime: 19 - i }),
        ),
      ];
      const readingOrder = new Map([
        ["s1", 0],
        ["s2", 1],
      ]);
      const args = {
        sceneId: "s1",
        events,
        participants: [],
        relations: [],
        sceneEvents: events.map(({ id }) => ({
          eventId: id,
          sceneId:
            id === "Concurrent" || id === "Future" || id.startsWith("Past")
              ? "s2"
              : "s1",
        })),
        calendar: CAL,
        readingOrder,
        codexNames: new Map<string, string>(),
        nodes: [
          {
            id: "s1",
            chronicleStartTime: 20,
            chronicleStartMinute: null,
            chronicleStartGranularity: "day",
            chroniclePrecision: "exact",
          },
        ],
        revealSceneView: {
          nodes: [
            { id: "s1", title: "First" },
            { id: "s2", title: "Second" },
          ],
          currentSceneId: "s1",
          readingOrder,
        },
        lang,
      };
      const full = assembleChronicleSnapshotText(args) ?? "";
      expect(full.match(/^- (\w+)/gm)).toEqual([
        "- Current",
        "- Past1",
        "- Past2",
        "- Past3",
        "- Past4",
        "- Past5",
        "- Past6",
        "- Concurrent",
      ]);
      expect(full).toContain(`${main}\n- Current（${sameDay}）\n`);
      expect(
        full.endsWith(`${sameTime}\n${intro}\n- Concurrent${unrevealed}`),
      ).toBe(true);
      expect(full.startsWith(`${guidance}\n`)).toBe(true);

      const withoutConcurrent = assembleChronicleSnapshotText({
        ...args,
        events: events.filter((e) => e.id !== "Concurrent"),
      });
      expect(withoutConcurrent).toContain(main);
      expect(withoutConcurrent).not.toContain(sameTime);
      expect(withoutConcurrent).not.toContain(intro);

      const sceneCodexIds = Array.from({ length: 10 }, (_, i) => `c${i}`);
      const trimmed =
        assembleChronicleSnapshotText({
          ...args,
          events: events.map((e) => ({
            ...e,
            title: e.title + "長".repeat(40),
          })),
          sceneCodexIds,
          codexNames: new Map(sceneCodexIds.map((id) => [id, "名".repeat(24)])),
        }) ?? "";
      expect(countTokens(trimmed)).toBeLessThanOrEqual(600);
      expect(trimmed).toContain("- Current");
      expect(trimmed).toContain("- Past5");
      expect(trimmed).not.toContain("Concurrent");
      expect(trimmed).not.toContain(sameTime);
      expect(trimmed).not.toContain(intro);
      expect(trimmed).not.toContain(guidance);
    },
  );

  it("stamp 済シーンで本文テキストを返す", () => {
    const text = assembleChronicleSnapshotText({
      sceneId: "s1",
      events: [
        mkEvent({ id: "e1", title: "戴冠式", startTime: 3, ordinal: "a3" }),
        mkEvent({
          id: "b",
          kind: "birth",
          primaryCodexId: "c1",
          startTime: 0,
          ordinal: "a0",
        }),
      ],
      participants: [],
      relations: [],
      sceneEvents: [{ sceneId: "s1", eventId: "e1" }],
      calendar: CAL,
      readingOrder: new Map([["s1", 0]]),
      codexNames: new Map([["c1", "アリス"]]),
      sceneCodexIds: ["c1"],
      lang: "ja",
    });
    expect(text).toContain("戴冠式");
    expect(text).toContain("アリス");
  });

  it("secret イベントは reveal シーンの位置に関係なく出る", () => {
    const events = [
      mkEvent({ id: "e1", title: "戴冠式", startTime: 2, ordinal: "a2" }),
      mkEvent({
        id: "sec",
        title: "毒殺の真相",
        startTime: 1,
        ordinal: "a1",
        secret: true,
        revealSceneId: "s2",
      }),
    ];
    const base = {
      events,
      participants: [],
      relations: [],
      sceneEvents: [{ sceneId: "s1", eventId: "e1" }],
      calendar: CAL,
      readingOrder: new Map<string, number>([
        ["s1", 0],
        ["s2", 1],
      ]),
      codexNames: new Map<string, string>(),
      lang: "ja",
    };
    // s1（reveal s2 より前）でも出る。
    const before = assembleChronicleSnapshotText({ ...base, sceneId: "s1" });
    expect(before).toContain("戴冠式");
    expect(before).toContain("毒殺");
    // s2（reveal 以降）も同様。
    const after = assembleChronicleSnapshotText({ ...base, sceneId: "s2" });
    expect(after).toContain("毒殺");
  });

  it.each([
    ["ja", "作中時刻: 未確定", "（日付は不確実）", "（近傍シーンから推定）"],
    [
      "en",
      "Story time: not determined",
      " (date uncertain)",
      " (estimated from a nearby scene)",
    ],
  ])(
    "renders undetermined time only alongside other rows and preserves time annotations (%s)",
    (lang, undetermined, uncertain, estimated) => {
      const args = {
        sceneId: "s1",
        events: [],
        participants: [],
        relations: [],
        sceneEvents: [],
        calendar: CAL,
        readingOrder: new Map(),
        codexNames: new Map(),
        lang,
      };
      expect(assembleChronicleSnapshotText(args)).toBeUndefined();
      const event = mkEvent({
        id: "Background",
        startTime: 1,
        precision: "unknown",
      });
      const withoutAnchor = assembleChronicleSnapshotText({
        ...args,
        events: [event],
      });
      expect(withoutAnchor?.split("\n")[0]).toBe(undetermined);
      expect(withoutAnchor).toContain("- Background");
      const borrowed = assembleChronicleSnapshotText({
        ...args,
        events: [event],
        sceneEvents: [{ sceneId: "s0", eventId: event.id }],
        readingOrder: new Map([
          ["s0", 0],
          ["s1", 1],
        ]),
      });
      expect(borrowed?.split("\n")[0]).toContain(estimated);
      expect(borrowed?.split("\n")[0]).toContain(uncertain);
    },
  );

  it("scene-own: 場面の日付で source=scene の時刻行(formattedDate)を出す", () => {
    const nodes = [
      {
        id: "s1",
        chronicleStartTime: 96212,
        chronicleStartMinute: 540,
        chronicleStartGranularity: "time",
        chroniclePrecision: "exact",
      },
    ];
    const text = assembleChronicleSnapshotText({
      sceneId: "s1",
      events: [
        mkEvent({ id: "e1", title: "邂逅", ordinal: "a1", startTime: 96000 }),
      ],
      participants: [],
      relations: [],
      sceneEvents: [], // stamp なし → scene-own が発火する条件
      calendar: CAL_MONTHS,
      readingOrder: new Map([["s1", 0]]),
      codexNames: new Map(),
      nodes,
      lang: "ja",
    });
    expect(text).toContain("作中時刻: 1267年4月3日 09:00");
    expect(text).toContain("邂逅"); // 場面の日付より前の出来事
  });

  it("events 0件でも現在シーンに暦日付があれば注入する（source=scene）", () => {
    const nodes = [
      {
        id: "s1",
        chronicleStartTime: 96212,
        chronicleStartMinute: null,
        chronicleStartGranularity: "day",
        chroniclePrecision: "exact",
      },
    ];
    const text = assembleChronicleSnapshotText({
      sceneId: "s1",
      events: [],
      participants: [],
      relations: [],
      sceneEvents: [],
      calendar: CAL_MONTHS,
      readingOrder: new Map([["s1", 0]]),
      codexNames: new Map(),
      nodes,
      lang: "ja",
    });
    expect(text).toBeDefined();
    expect(text).toContain("作中時刻: 1267年4月3日");
  });

  it("暦日付が全 event より前のシーン: 時刻行は出るが未来の出来事は背景に漏らさない（source=scene）", () => {
    // recent/offpage/causal は空（まだ何も起きていない＝正しい）が、時刻行は注入される。
    // 未来の出来事を offpage に出すと「既に起きた背景」と誤読させる spoiler になるため出さない。
    const nodes = [
      {
        id: "s1",
        chronicleStartTime: 0,
        chronicleStartMinute: null,
        chronicleStartGranularity: "day",
        chroniclePrecision: "exact",
      },
    ];
    const text = assembleChronicleSnapshotText({
      sceneId: "s1",
      events: [
        mkEvent({
          id: "e1",
          title: "未来の出立",
          ordinal: "a1",
          startTime: 96000,
        }),
        mkEvent({
          id: "e3",
          title: "未来の決戦",
          ordinal: "a3",
          startTime: 96500,
        }),
      ],
      participants: [],
      relations: [],
      sceneEvents: [],
      calendar: CAL_MONTHS,
      readingOrder: new Map([["s1", 0]]),
      codexNames: new Map(),
      nodes,
      lang: "ja",
    });
    expect(text).toBeDefined();
    expect(text).toContain("作中時刻: 1000年1月1日"); // barren ではない＝日付は注入される
    expect(text).not.toContain("未来の出立"); // 未来の出来事は背景に漏らさない
    expect(text).not.toContain("未来の決戦");
  });
});
