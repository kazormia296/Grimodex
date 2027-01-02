// MP-4b PR-7a: the four chronicle tools of the read core, on in-memory ports.
// These tests fix the project gate, read order, CSR/1 Codex visibility rule,
// and result shape. Renderer parity is updated separately in PR-3d. Relative
// imports only (the electron vitest config has no `@` alias).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_APPLIED_PHASES,
  MAX_EXPOSURE_ITEMS,
} from "../../agentRunLimits.js";
import { judgeResume } from "../../agentRunResumeJudge.js";
import { formatToolResult } from "../../../main/mastra/agentLoopRules.js";
import { readMainAuthorOrders } from "../../../main/mastraRead/typed.js";
import { buildSceneTimeIndex } from "../features/codex/context/sceneTimeIndex.js";

import {
  CoreProjectRequiredError,
  type CoreChronicleReadContext,
  type CoreTreeNode,
  type CoreTreeState,
  type CoreUiLanguage,
} from "../../mastraRead/ports.js";
import type {
  CalendarRow,
  EventRelationRow,
  EventRow,
  ParticipantRow,
  SceneEventRow,
} from "../features/chronicle/eventRows.js";
import { assembleChronicleSnapshotText } from "../features/chronicle/chronicleSnapshot.js";
import { normalizeCalendarRow } from "../features/chronicle/readRows.js";
import {
  CHRONICLE_READ_TOOL_NAMES,
  createChronicleReadExecutors,
} from "./chronicleReadExecutors.js";
import { CORE_READ_TOOL_NAMES } from "./readExecutors.js";
import * as orderFlag from "./chronicleAuthorOrderFlag.js";

const event = (id: string, over: Partial<EventRow> = {}): EventRow => ({
  id,
  projectId: "p1",
  title: `title-${id}`,
  note: null,
  detail: null,
  ordinal: "a0",
  primaryCodexId: null,
  laneGroup: null,
  locationCodexId: null,
  startTime: null,
  endTime: null,
  startMinute: null,
  endMinute: null,
  startGranularity: over.startTime != null ? "day" : "none",
  endGranularity: "none",
  precision: "exact",
  kind: "generic",
  secret: false,
  revealSceneId: null,
  version: 0,
  createdAt: "c",
  updatedAt: "u",
  ...over,
});

const scene = (
  id: string,
  sortOrder: string,
  over: Partial<CoreTreeNode> = {},
): CoreTreeNode => ({
  id,
  parentId: null,
  nodeType: "scene",
  title: `scene-${id}`,
  sortOrder,
  storyTimeOrder: null,
  archivedAt: null,
  ...over,
});

const CALENDAR: CalendarRow = normalizeCalendarRow({ projectId: "p1" });

// s1 < s2 < s3 in the reading order.
const NODES: CoreTreeNode[] = [
  scene("s1", "a0"),
  scene("s2", "a1"),
  scene("s3", "a2"),
];

interface World {
  listAuthorOrders?: CoreChronicleReadContext["listAuthorOrders"];
  projectId?: string;
  nodes?: CoreTreeNode[];
  activeSceneId?: string | null;
  events?: EventRow[];
  sceneEvents?: SceneEventRow[];
  participants?: ParticipantRow[];
  relations?: EventRelationRow[];
  calendar?: CalendarRow | null;
  names?: Record<string, string>;
  /** The reading order the port answers; default: the scenes of `nodes` in array order. */
  readingOrder?: ReadonlyMap<string, number>;
  lang?: CoreUiLanguage;
  resultTokenCap?: number;
}

function makeCtx(world: World = {}) {
  const log: string[] = [];
  const nodes = world.nodes ?? NODES;
  const state: CoreTreeState = {
    projectId: world.projectId ?? "p1",
    nodes,
    activeSceneId:
      world.activeSceneId === undefined ? "s3" : world.activeSceneId,
  };
  const names = new Map(Object.entries(world.names ?? {}));
  const getTreeState = vi.fn(() => {
    log.push("getTreeState");
    return state;
  });
  const chronicle = {
    getEvents: vi.fn(async (_p: string) => {
      log.push("getEvents");
      return world.events ?? [];
    }),
    getSceneEvents: vi.fn(async (_p: string) => {
      log.push("getSceneEvents");
      return world.sceneEvents ?? [];
    }),
    getCodexNames: vi.fn(async (_p: string) => {
      log.push("getCodexNames");
      return names;
    }),
    listHiddenCodexIds: vi.fn(async (_p: string, _ids: readonly string[]) => {
      log.push("listHiddenCodexIds");
      return new Set<string>();
    }),
    getCodexNameRows: vi.fn(async (_p: string) =>
      [...names].map(([id, name]) => ({ id, name, version: 1 })),
    ),
    listHiddenCodexIdsWithEvidence: vi.fn<
      CoreChronicleReadContext["chronicle"]["listHiddenCodexIdsWithEvidence"]
    >(async (_p, ids) => ({
      hidden: new Set(),
      evidence: {
        rows: ids.map((id) => ({ id, version: 2 })),
        texts: new Map(ids.map((id) => [id, { released: false }])),
        phases: [],
      },
    })),
    getReadingOrder: vi.fn((ns: readonly CoreTreeNode[]) => {
      log.push("getReadingOrder");
      return (
        world.readingOrder ??
        new Map(
          ns
            .filter((n) => n.nodeType === "scene" && !n.archivedAt)
            .map((n, i) => [n.id, i]),
        )
      );
    }),
    listParticipants: vi.fn(async (_p: string, ids?: string[]) => {
      log.push("listParticipants");
      return (world.participants ?? []).filter(
        (participant) => !ids || ids.includes(participant.eventId),
      );
    }),
    listRelations: vi.fn(async (_p: string) => {
      log.push("listRelations");
      return world.relations ?? [];
    }),
    getCalendar: vi.fn(async (_p: string) => {
      log.push("getCalendar");
      return world.calendar === undefined ? CALENDAR : world.calendar;
    }),
  };
  const getUiLanguage = vi.fn(() => world.lang ?? "ja");
  const ctx: CoreChronicleReadContext = {
    getTreeState,
    countTokens: (text) => text.length,
    getUiLanguage,
    chronicle,
    resultTokenCap: world.resultTokenCap,
    listAuthorOrders: world.listAuthorOrders,
  };
  return {
    executors: createChronicleReadExecutors(ctx),
    chronicle,
    getTreeState,
    getUiLanguage,
    log,
    nodes,
  };
}

describe("年表の読み取り結果の前後登録", () => {
  afterEach(() => vi.restoreAllMocks());
  const tools = [
    ["list_events", {}],
    ["get_event_detail", { eventId: "a" }],
    ["get_character_timeline", { codexId: "visible" }],
    ["get_chronicle_state", {}],
  ] as const;
  const item = (eventId: string) => ({ kind: "event", eventId });
  const start = { kind: "scene", sceneId: "s1" };
  const exact = (ref: string) => ({ kind: "exact", ref });
  const main = {
    timeline: exact("timeline:main"),
    worldline: exact("worldline:prime"),
    narrativeLayer: exact("layer:manuscript"),
  };
  const onMain = (events: EventRow[]) => ({
    events,
    sceneEvents: events.map(({ id }) => ({ sceneId: "s1", eventId: id })),
  });
  const order = (
    before: object,
    after: object,
    beforeAxes: readonly unknown[] = [main],
    afterAxes: readonly unknown[] = [main],
  ) => ({
    before,
    after,
    axes: { before: beforeAxes, after: afterAxes },
    seen: {
      before: before === start ? { version: 0, queryIdentity: main } : 0,
      after: 0,
    },
    orderId: "internal",
    semanticKey: "internal",
    rowVersion: 7,
    createdAt: "internal",
    savedMark: "undetermined",
  });
  const pair = (before: string, after: string) => ({
    before:
      before === "s1"
        ? { kind: "scene", title: "scene-s1" }
        : { kind: "event", title: `title-${before}`, position: "unknown" },
    after: { kind: "event", title: `title-${after}`, position: "unknown" },
    relation: "before",
  });
  const events = [
    event("a", { primaryCodexId: "visible" }),
    event("b"),
    event("c"),
    event("primary", { primaryCodexId: "hidden-person" }),
    event("location", { locationCodexId: "hidden-place" }),
    event("participant"),
  ];
  const rows = [
    order(start, item("a")),
    order(item("a"), item("b")),
    ...["primary", "location", "participant"].flatMap((id) => [
      order(item("a"), item(id)),
      order(item(id), item("c")),
    ]),
  ];
  function enableOrders() {
    vi.spyOn(
      orderFlag,
      "CHRONICLE_AUTHOR_ORDERS_FOR_AI",
      "get",
    ).mockReturnValue(true);
  }
  function setup(enabled = true) {
    if (enabled) enableOrders();
    const listAuthorOrders = vi.fn(async () => rows);
    const { chronicle, executors } = makeCtx({
      ...onMain(events),
      participants: [
        { eventId: "participant", codexEntryId: "hidden-guest", role: null },
      ],
      listAuthorOrders,
    });
    const hidden = (ids: readonly string[]) =>
      new Set(ids.filter((id) => id.startsWith("hidden-")));
    chronicle.listHiddenCodexIds.mockImplementation(async (_, ids) =>
      hidden(ids),
    );
    chronicle.listHiddenCodexIdsWithEvidence.mockImplementation(
      async (_, ids) => ({ hidden: hidden(ids) }),
    );
    return { executors, listAuthorOrders };
  }

  it("全4道具で端の位置・開示印を一覧と揃え、参加者端も記録して再送時に除く", async () => {
    enableOrders();
    const orderedEvents = [
      event("before", {
        primaryCodexId: "person",
        startTime: 100,
        startGranularity: "day",
        revealSceneId: "s2",
      }),
      event("current", { startTime: 200, startGranularity: "day" }),
      event("after", {
        startTime: 300,
        startGranularity: "day",
        revealSceneId: "s2",
      }),
    ];
    const listAuthorOrders = vi.fn(async () => [
      order(item("before"), item("current")),
      order(item("current"), item("after")),
      order(item("current"), item("participant-end")),
    ]);
    const c = makeCtx({
      events: [
        ...orderedEvents,
        event("participant-end", { startTime: 400, startGranularity: "day" }),
      ],
      activeSceneId: "s1",
      nodes: [
        scene("s1", "a0", {
          chronicleStartTime: 200,
          chronicleStartMinute: null,
          chronicleStartGranularity: "day",
          chroniclePrecision: "exact",
        }),
        ...NODES.slice(1),
      ],
      sceneEvents: [
        { sceneId: "s2", eventId: "before" },
        { sceneId: "s1", eventId: "current" },
        { sceneId: "s3", eventId: "after" },
        { sceneId: "s3", eventId: "participant-end" },
      ],
      participants: [
        { eventId: "after", codexEntryId: "guest", role: null },
        { eventId: "participant-end", codexEntryId: "guest", role: null },
      ],
      names: { person: "Person", guest: "Guest" },
      listAuthorOrders,
    });
    const output = async (
      tool: (typeof tools)[number][0],
      params: Record<string, unknown>,
    ) => {
      const result = await c.executors[tool](params, undefined, true);
      return {
        content: result.content as {
          authorOrders: { registered: { before: object; after: object }[] };
        },
        exposure: result.exposure,
      };
    };
    const listedOutput = await output("list_events", {});
    const detailOutput = await output("get_event_detail", {
      eventId: "before",
    });
    const timelineOutput = await output("get_character_timeline", {
      codexId: "person",
    });
    const stateOutput = await output("get_chronicle_state", { sceneId: "s1" });
    const listed = listedOutput.content;
    const detail = detailOutput.content;
    const timeline = timelineOutput.content;
    const state = stateOutput.content;
    const endpoint = (value: typeof listed, id: string) =>
      value.authorOrders.registered
        .flatMap(({ before, after }) => [before, after])
        .find((item) => (item as { title?: string }).title === `title-${id}`);
    for (const value of [detail, timeline, state]) {
      expect(endpoint(value, "before")).toEqual(endpoint(listed, "before"));
      expect(endpoint(value, "current")).toEqual(endpoint(listed, "current"));
      expect(endpoint(value, "after")).toEqual(endpoint(listed, "after"));
    }
    expect(endpoint(detail, "before")).toMatchObject({
      position: "before",
      revealScene: { id: "s2", revealedToReader: false },
    });
    expect(endpoint(detail, "current")).toMatchObject({ position: "current" });
    expect(endpoint(detail, "after")).toMatchObject({
      position: "after",
      revealScene: { id: "s2", revealedToReader: false },
    });
    for (const result of [
      listedOutput,
      detailOutput,
      timelineOutput,
      stateOutput,
    ]) {
      expect(result.exposure?.map(({ entryId }) => entryId)).toContain("guest");
    }

    const participantOnly = makeCtx({
      events: [event("visible"), event("participant-end")],
      participants: [
        { eventId: "participant-end", codexEntryId: "guest", role: null },
      ],
      listAuthorOrders: vi.fn(async () => [
        order(item("visible"), item("participant-end")),
      ]),
    });
    participantOnly.chronicle.listHiddenCodexIdsWithEvidence.mockImplementation(
      async (_p, ids) => ({
        hidden: new Set(ids.filter((id) => id === "guest")),
        evidence: {
          rows: ids.map((id) => ({ id, version: 1 })),
          texts: new Map(
            ids
              .filter((id) => id !== "guest")
              .map((id) => [id, { released: false }]),
          ),
          phases: [],
        },
      }),
    );
    const recorded = await participantOnly.executors.list_events(
      {},
      undefined,
      true,
    );
    expect(recorded.content).toMatchObject({
      authorOrders: { registered: [], inferred: [] },
    });
    expect(recorded.exposure?.map(({ entryId }) => entryId)).not.toContain(
      "guest",
    );

    const visible = makeCtx({
      events: [event("visible"), event("participant-end")],
      participants: [
        { eventId: "participant-end", codexEntryId: "guest", role: null },
      ],
      listAuthorOrders: vi.fn(async () => [
        order(item("visible"), item("participant-end")),
      ]),
    });
    const first = await visible.executors.list_events({}, undefined, true);
    expect(first.exposure?.map(({ entryId }) => entryId)).toContain("guest");
    expect(
      judgeResume(
        {
          anchorSceneId: "s3",
          complete: true,
          items: first.exposure!.map((item) => ({
            ...item,
            source: "tool",
            toolCallId: "orders",
          })),
        },
        {
          entries: [
            {
              id: "guest",
              version: 3,
              contextMode: "always",
              summary: null,
              content: "",
            },
          ],
          phases: [],
          sceneTimeIndex: {
            ...buildSceneTimeIndex([]),
            readingOrder: new Map([["s3", 0]]),
            liveSceneCount: 1,
          },
          resolutionMode: { kind: "resolved", mode: "reading" },
        },
      ),
    ).toEqual({ kind: "strip", toolCallIds: ["orders"] });
  });

  it.each([
    [{ sceneId: "s1" }, "current", "after", false],
    [{}, "before", "current", true],
  ] as const)(
    "get_chronicle_state: 登録の端の位置と開示印は指定場面を優先する (%j)",
    async (params, before, after, revealedToReader) => {
      enableOrders();
      const { executors } = makeCtx({
        activeSceneId: "s3",
        events: [
          event("early", { startTime: 10 }),
          event("late", { startTime: 30, revealSceneId: "s2" }),
        ],
        sceneEvents: [
          { sceneId: "s1", eventId: "early" },
          { sceneId: "s3", eventId: "late" },
        ],
        listAuthorOrders: vi.fn(async () => [
          order(item("early"), item("late")),
        ]),
      });

      const { content } = await executors.get_chronicle_state(params);
      expect(content).toMatchObject({
        authorOrders: {
          registered: [
            {
              before: { title: "title-early", position: before },
              after: {
                title: "title-late",
                position: after,
                revealScene: { id: "s2", revealedToReader },
              },
            },
          ],
        },
      });
    },
  );

  it("端に一覧と同じ位置・開示印を付け、後の隠しを再送に反映する", async () => {
    enableOrders();
    const orderedEvents = [
      event("left", { primaryCodexId: "person", revealSceneId: "s1" }),
      event("right", { locationCodexId: "place" }),
    ];
    const listAuthorOrders = vi.fn(async () => [
      order(item("left"), item("right")),
    ]);
    const c = makeCtx({
      events: orderedEvents,
      sceneEvents: orderedEvents.map(({ id }) => ({
        sceneId: "s1",
        eventId: id,
      })),
      names: { person: "Person", place: "Place" },
      listAuthorOrders,
    });
    let hideEndpoints = false;
    const hiddenIds = (ids: readonly string[]) =>
      new Set(
        hideEndpoints
          ? ids.filter((id) => id === "person" || id === "place")
          : [],
      );
    c.chronicle.listHiddenCodexIds.mockImplementation(async (_projectId, ids) =>
      hiddenIds(ids),
    );
    c.chronicle.listHiddenCodexIdsWithEvidence.mockImplementation(
      async (_projectId, ids) => ({
        hidden: hiddenIds(ids),
        evidence: {
          rows: ids.map((id) => ({ id, version: 1 })),
          texts: new Map(ids.map((id) => [id, { released: false }])),
          phases: [],
        },
      }),
    );
    const first = await c.executors.list_events({}, undefined, true);
    const pair = (
      first.content as {
        authorOrders: { registered: Array<{ before: object; after: object }> };
      }
    ).authorOrders.registered[0]!;
    expect(pair.before).toMatchObject({
      kind: "event",
      title: "title-left",
      position: "unknown",
      revealScene: { id: "s1", title: "scene-s1", revealedToReader: true },
    });
    expect(pair.after).toMatchObject({
      kind: "event",
      title: "title-right",
      position: "unknown",
    });
    expect(new Set(first.exposure?.map(({ entryId }) => entryId))).toEqual(
      new Set(["person", "place"]),
    );

    hideEndpoints = true;
    const resent = await c.executors.list_events({});
    expect(resent.content).toHaveProperty("authorOrders", {
      registered: [],
      inferred: [],
    });
  });

  it.each(tools)(
    "%s: 門が閉じている時は登録を読まず欄も出さない",
    async (tool, args) => {
      expect(orderFlag.CHRONICLE_AUTHOR_ORDERS_FOR_AI).toBe(false);
      const { executors, listAuthorOrders } = setup(false);
      expect((await executors[tool](args)).content).not.toHaveProperty(
        "authorOrders",
      );
      expect(listAuthorOrders).not.toHaveBeenCalled();
    },
  );

  it.each(tools)(
    "%s: 隠した人物・場所・参加者の両側の登録と、それを経由する推移を除く",
    async (tool, args) => {
      const { executors, listAuthorOrders } = setup();
      for (const exposure of [false, true]) {
        const result = await executors[tool](args, undefined, exposure);
        expect(listAuthorOrders).toHaveBeenCalledWith("p1");
        expect(result.content).toHaveProperty("authorOrders", {
          registered: [pair("s1", "a"), pair("a", "b")],
          inferred: [pair("s1", "b")],
        });
        expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
      }
    },
  );

  it.each(tools)(
    "%s: 壊れた登録は省略数に含めず、時間軸不明の組だけを数える",
    async (tool, args) => {
      enableOrders();
      const narrativeAuthorOrderList = vi.fn(async () =>
        JSON.stringify({
          orders: [
            order(start, item("a")),
            order(start, item("b"), [main], [null]),
          ],
          skippedBroken: 1,
        }),
      );
      const { executors } = makeCtx({
        events,
        sceneEvents: [
          { sceneId: "s1", eventId: "a" },
          { sceneId: "s3", eventId: "b" },
        ],
        listAuthorOrders: (id) =>
          readMainAuthorOrders({ narrativeAuthorOrderList }, {}, id),
      });
      const result = await executors[tool](args);
      expect(narrativeAuthorOrderList).toHaveBeenCalledExactlyOnceWith(
        "p1",
        true,
      );
      expect(result.content).toHaveProperty("authorOrders", {
        registered: [pair("s1", "a")],
        inferred: [],
        omitted: 1,
      });
    },
  );

  it.each(tools)(
    "%s: 壊れた行だけがあるときは省略数も案内も出さない",
    async (tool, args) => {
      enableOrders();
      const { executors } = makeCtx({
        events,
        sceneEvents: [],
        listAuthorOrders: (id) =>
          readMainAuthorOrders(
            {
              narrativeAuthorOrderList: vi.fn(async () =>
                JSON.stringify({ orders: [], skippedBroken: 5 }),
              ),
            },
            {},
            id,
          ),
      });
      const result = await executors[tool](args);
      expect(result.content).toHaveProperty("authorOrders", {
        registered: [],
        inferred: [],
      });
    },
  );

  it.each(tools)("%s: 登録の管理欄を送らない", async (tool, args) => {
    const { executors } = setup();
    const result = await executors[tool](args);
    expect(result.content).toHaveProperty("authorOrders");
    expect(JSON.stringify(result)).not.toMatch(
      /order_?id|semantic_?key|row_?version|created_?at|saved_?mark|internal|"seen"|"axes"|"query_?identity"/iu,
    );
  });

  const scenePair = (left: object, right: object) => ({
    ...order(start, { kind: "scene", sceneId: "s2" }, [left], [right]),
    seen: {
      before: { version: 0, queryIdentity: left },
      after: { version: 0, queryIdentity: right },
    },
  });
  const alternate = { ...main, timeline: exact("timeline:other") };
  const unset = { kind: "unresolved", reason: "author-unset" };
  const legacy = { kind: "unresolved", reason: "legacy-axis-unknown" };
  const unresolved = (axis: object) => ({
    timeline: axis,
    worldline: axis,
    narrativeLayer: axis,
  });

  const links = (eventId: string, axes: readonly unknown[]) =>
    axes.map((_, i) => ({ eventId, sceneId: `s${i + 1}` }));

  it.each([
    ["端にない主軸の場面", [main], [main]],
    ["端にない別軸の場面", [alternate], [alternate]],
    ["結び付きなし", [], []],
    ["結び付きなしと明示主軸", [], [main]],
    [
      "主軸と未設定の場面",
      [main, unresolved(legacy)],
      [main, unresolved(legacy)],
    ],
  ] as const)(
    "出来事だけの登録（%s）を同じ軸の1組として返す",
    async (_, left, right) => {
      enableOrders();
      const { executors } = makeCtx({
        events,
        sceneEvents: [...links("a", left), ...links("b", right)],
        listAuthorOrders: async () => [
          order(item("a"), item("b"), left, right),
        ],
      });
      expect((await executors.list_events({})).content).toHaveProperty(
        "authorOrders",
        {
          registered: [pair("a", "b")],
          inferred: [],
        },
      );
    },
  );

  it.each([
    ["結び付きなしと主軸", [], main, true],
    ["結び付きなしと別軸", [], alternate, false],
    ["主軸と別軸に結ばれた出来事と主軸", [main, alternate], main, false],
  ] as const)(
    "出来事と場面（%s）は主軸どうしの組だけを返す",
    async (_, axes, sceneAxis, send) => {
      enableOrders();
      const { executors } = makeCtx({
        events,
        sceneEvents: links("a", axes),
        listAuthorOrders: async () => [
          {
            ...order(item("a"), start, axes, [sceneAxis]),
            seen: {
              before: 0,
              after: { version: 0, queryIdentity: sceneAxis },
            },
          },
        ],
      });
      const registered = [
        {
          before: { kind: "event", title: "title-a", position: "unknown" },
          after: { kind: "scene", title: "scene-s1" },
          relation: "before",
        },
      ];
      expect((await executors.list_events({})).content).toHaveProperty(
        "authorOrders",
        send
          ? { registered, inferred: [] }
          : { registered: [], inferred: [], omitted: 1 },
      );
    },
  );

  it.each([
    ["legacy-axis-unknown 同士", unresolved(legacy), unresolved(legacy)],
    ["主軸と author-unset", main, unresolved(unset)],
  ] as const)(
    "場面の組（%s）は主軸として0組から1組に増える",
    async (_, left, right) => {
      enableOrders();
      const { executors } = makeCtx({
        listAuthorOrders: async () => [scenePair(left, right)],
      });
      expect((await executors.list_events({})).content).toHaveProperty(
        "authorOrders",
        {
          registered: [
            {
              before: { kind: "scene", title: "scene-s1" },
              after: { kind: "scene", title: "scene-s2" },
              relation: "before",
            },
          ],
          inferred: [],
        },
      );
    },
  );

  it("検証に失敗した場面を seen の主軸で補わない", async () => {
    enableOrders();
    const { executors } = makeCtx({
      listAuthorOrders: async () => [
        { ...scenePair(main, main), axes: { before: [null], after: [main] } },
      ],
    });
    expect((await executors.list_events({})).content).toHaveProperty(
      "authorOrders",
      {
        registered: [],
        inferred: [],
        omitted: 1,
      },
    );
  });

  it("行の読み取り中の SQL 障害は省略せず道具のエラーになる", async () => {
    enableOrders();
    const failure = new Error("no such column: version");
    const narrativeAuthorOrderList = vi.fn(async () => {
      throw failure;
    });
    const { executors } = makeCtx({
      listAuthorOrders: (id) =>
        readMainAuthorOrders({ narrativeAuthorOrderList }, {}, id),
    });
    await expect(executors.list_events({})).rejects.toBe(failure);
    expect(narrativeAuthorOrderList).toHaveBeenCalledExactlyOnceWith(
      "p1",
      true,
    );
  });

  it.each([
    [
      "3軸とも対象外の理由で未解決",
      {
        timeline: { kind: "unresolved", reason: "unknown-timeline" },
        worldline: { kind: "unresolved", reason: "unknown-worldline" },
        narrativeLayer: { kind: "unresolved", reason: "unknown-layer" },
      },
    ],
    ["時間軸が未解決", { ...main, timeline: unset }],
    ["時間軸が異なる", alternate],
    ["世界線が異なる", { ...main, worldline: exact("worldline:other") }],
    ["物語層が異なる", { ...main, narrativeLayer: exact("layer:other") }],
  ] as const)("場面の組（%s）は送らず省略数に含める", async (_, right) => {
    enableOrders();
    const { executors } = makeCtx({
      listAuthorOrders: async () => [scenePair(main, right)],
    });
    expect((await executors.list_events({})).content).toHaveProperty(
      "authorOrders",
      { registered: [], inferred: [], omitted: 1 },
    );
  });

  it.each(tools)(
    "%s: 後の登録にある同じ別軸の場面から出来事の軸を借りる",
    async (tool, args) => {
      enableOrders();
      const { executors, chronicle } = makeCtx({
        events,
        sceneEvents: [
          { eventId: "a", sceneId: "s1" },
          { eventId: "a", sceneId: "s2" },
          { eventId: "b", sceneId: "s2" },
        ],
        listAuthorOrders: async () => [
          order(item("a"), item("b"), [alternate, alternate], [alternate]),
          scenePair(alternate, alternate),
        ],
      });
      const { content } = await executors[tool](args);
      expect(content).toHaveProperty("authorOrders", {
        registered: [
          pair("a", "b"),
          {
            before: { kind: "scene", title: "scene-s1" },
            after: { kind: "scene", title: "scene-s2" },
            relation: "before",
          },
        ],
        inferred: [],
      });
      expect(chronicle.getSceneEvents).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["軸の情報なし", ["s3"]],
    ["一部の軸が不明", ["s1", "s3"]],
    ["複数軸に結び付き", ["s1", "s2"]],
    ["相手と別軸", ["s2"]],
  ] as const)("出来事（%s）の登録と推移を送らない", async (_, ids) => {
    enableOrders();
    const axes = ids.map((id) =>
      id === "s1" ? main : id === "s2" ? alternate : null,
    );
    const { executors } = makeCtx({
      events,
      sceneEvents: [
        ...ids.map((sceneId) => ({ eventId: "a", sceneId })),
        { eventId: "b", sceneId: "s1" },
      ],
      listAuthorOrders: async () => [
        order(start, item("a"), [main], axes),
        order(item("a"), item("b"), axes),
        scenePair(main, alternate),
      ],
    });
    expect((await executors.list_events({})).content).toHaveProperty(
      "authorOrders",
      { registered: [], inferred: [], omitted: 3 },
    );
  });

  it.each(tools)(
    "%s: 64k の予算で本体を残し、省いた登録と推移を数え、送信・再開とも JSON を保つ",
    async (tool, args) => {
      enableOrders();
      const chain = Array.from({ length: 20 }, (_, i) =>
        event(i === 0 ? "a" : String(i), { primaryCodexId: "visible" }),
      );
      const budget = 64_000;
      const count = (text: string) => text.length;
      const world = { ...onMain(chain), resultTokenCap: budget / 4 };
      const original = await makeCtx(world).executors[tool](args);
      const { executors } = makeCtx({
        ...world,
        listAuthorOrders: async () =>
          chain
            .slice(1)
            .map((e, i) =>
              order(i === 0 ? start : item(chain[i].id), item(e.id)),
            ),
      });
      const result = await executors[tool](args);
      const text = JSON.stringify(result.content);
      const main = formatToolResult(
        { text, summary: result.summary },
        budget,
        count,
      );
      const path = "../../../../src/features/chat/agent/agentLoopResume.ts";
      const { formatAgentLoopToolResult } = await import(path);
      const resumed = formatAgentLoopToolResult(
        { ...result, toolCallId: "call" },
        budget,
        count,
      );
      expect(resumed.content).toBe(main.content);
      expect(main.content.length).toBeLessThanOrEqual(world.resultTokenCap);
      expect(result.tokensUsed).toBe(main.content.length);
      const { authorOrders, ...body } = JSON.parse(main.content);
      expect(body).toEqual(original.content);
      if (tool === "list_events" || tool === "get_character_timeline") {
        expect(body.events).toHaveLength(chain.length);
        expect(Object.keys(result.content as object)).toEqual([
          ...(tool === "get_character_timeline" ? ["character"] : []),
          "currentScene",
          "authorOrders",
          "events",
        ]);
      }
      expect(authorOrders.registered).toHaveLength(19);
      expect(authorOrders.inferred.length).toBeGreaterThan(0);
      expect(authorOrders.omitted).toBe(171 - authorOrders.inferred.length);
      expect(authorOrders.omitted).toBeGreaterThan(0);
    },
  );

  it.each(["list_events", "get_character_timeline"] as const)(
    "%s: 出来事だけでも上限を超えるとき、登録より先に出来事を確保する",
    async (tool) => {
      enableOrders();
      const many = Array.from({ length: 200 }, (_, i) =>
        event(String(i), { primaryCodexId: "visible" }),
      );
      const world = { ...onMain(many), resultTokenCap: 16_000 };
      const args = { codexId: "visible" };
      const original = await makeCtx(world).executors[tool](args);
      const result = await makeCtx({
        ...world,
        listAuthorOrders: async () => many.map((e) => order(start, item(e.id))),
      }).executors[tool](args);
      expect(result.tokensUsed).toBeLessThanOrEqual(world.resultTokenCap);
      const { events, omitted, authorOrders } = JSON.parse(
        JSON.stringify(result.content),
      );
      expect(events.length).toBeGreaterThan(0);
      expect(original.content).toEqual(
        expect.objectContaining({ events, omitted }),
      );
      expect(omitted.undated).toBe(many.length - events.length);
      expect(authorOrders.omitted).toBe(
        many.length - authorOrders.registered.length,
      );
    },
  );

  it("出来事だけで上限ちょうどのときも省いた組数を残す", async () => {
    enableOrders();
    const original = await makeCtx(onMain(events)).executors.list_events({});
    const { executors } = makeCtx({
      ...onMain(events),
      resultTokenCap: original.tokensUsed,
      listAuthorOrders: async () => [order(start, item("a"))],
    });
    const result = await executors.list_events({});
    expect(result.tokensUsed).toBeLessThanOrEqual(original.tokensUsed);
    expect(result.content).toHaveProperty("events.0");
    expect(result.content).toHaveProperty("authorOrders.omitted", 1);
  });

  it("一周する登録は矛盾とし、そこを経由した推移だけを除く", async () => {
    enableOrders();
    const cycle = [
      ["a", "b"],
      ["b", "c"],
      ["c", "a"],
    ] as const;
    const { executors } = makeCtx({
      ...onMain([...events, event("d")]),
      listAuthorOrders: async () => [
        ...cycle.map(([a, b]) => order(item(a), item(b))),
        order(start, item("d")),
        order(item("d"), item("a")),
      ],
    });
    expect((await executors.list_events({})).content).toHaveProperty(
      "authorOrders",
      {
        registered: [
          ...cycle.map(([a, b]) => ({ ...pair(a, b), relation: "conflict" })),
          pair("s1", "d"),
          pair("d", "a"),
        ],
        inferred: [pair("s1", "a")],
      },
    );
  });

  it("表示上限より後ろの登録で一周しても矛盾を見落とさない", async () => {
    enableOrders();
    const extra = Array.from({ length: 198 }, (_, i) => event(String(i)));
    const { executors } = makeCtx({
      ...onMain([...events, ...extra]),
      listAuthorOrders: async () => [
        order(item("a"), item("b")),
        order(item("b"), item("c")),
        ...extra.map(({ id }) => order(start, item(id))),
        order(item("c"), item("a")),
      ],
    });
    const { content } = await executors.list_events({});
    expect(content).toHaveProperty(
      "authorOrders.registered.0.relation",
      "conflict",
    );
    expect(content).toHaveProperty(
      "authorOrders.registered.1.relation",
      "conflict",
    );
    expect(content).toHaveProperty(
      "authorOrders.registered.2.relation",
      "before",
    );
    expect(content).toHaveProperty("authorOrders.inferred", []);
  });

  it("複数の経路と登録済みの推移は重複せず、削除・版違いの端点を経由しない", async () => {
    const { executors, listAuthorOrders } = setup();
    listAuthorOrders.mockResolvedValue([
      order(start, item("a")),
      order(item("a"), item("b")),
      order(start, item("b")),
      order(item("b"), item("c")),
      order(item("missing"), item("c")),
      { ...order(item("c"), item("a")), seen: { before: 1, after: 0 } },
    ]);
    expect((await executors.list_events({})).content).toHaveProperty(
      "authorOrders",
      {
        registered: [
          pair("s1", "a"),
          pair("a", "b"),
          pair("s1", "b"),
          pair("b", "c"),
        ],
        inferred: [pair("s1", "c"), pair("a", "c")],
      },
    );
  });

  it.each([
    { total: 200, transitive: false },
    { total: 201, transitive: false },
    { total: 200, transitive: true },
    { total: 201, transitive: true },
  ])(
    "隠した組を除き $total 組（推移あり: $transitive）の上限と案内",
    async ({ total, transitive }) => {
      enableOrders();
      const extra = Array.from(
        { length: transitive ? total - 3 : total },
        (_, i) => event(String(i)),
      );
      const { executors, chronicle } = makeCtx({
        ...onMain([...events, ...extra]),
        listAuthorOrders: async () => [
          order(start, item("primary")),
          ...extra.map(({ id }) => order(start, item(id))),
          ...(transitive
            ? [order(item("a"), item("b")), order(item("b"), item("c"))]
            : []),
        ],
      });
      chronicle.listHiddenCodexIds.mockResolvedValue(
        new Set(["hidden-person"]),
      );
      const { content } = await executors.list_events({});
      expect(content).toHaveProperty("authorOrders", {
        registered: [
          ...extra.slice(0, 200).map(({ id }) => pair("s1", id)),
          ...(transitive ? [pair("a", "b"), pair("b", "c")] : []),
        ],
        inferred: transitive && total === 200 ? [pair("a", "c")] : [],
        ...(total === 201 && { notice: "ほかにも登録があります" }),
      });
      expect(
        JSON.stringify(content).split("ほかにも登録があります").length - 1,
      ).toBe(total - 200);
    },
  );
});

describe("Chronicle Codex exposure", () => {
  const participants: ParticipantRow[] = [
    { eventId: "event", codexEntryId: "withName", role: "witness" },
    { eventId: "event", codexEntryId: "idOnly", role: null },
    { eventId: "event", codexEntryId: "hiddenPerson", role: null },
  ];
  const world: World = {
    names: {
      primary: "Same name",
      place: "Place",
      withName: "Witness",
      omitted: "Same name",
      hiddenPerson: "Hidden",
      hiddenPlace: "Hidden place",
      unused: "Unused",
    },
    events: [
      event("event", {
        primaryCodexId: "primary",
        locationCodexId: "place",
        startTime: 1,
      }),
      event("no-primary", { locationCodexId: "hiddenPlace" }),
      event("hidden-primary", { primaryCodexId: "hiddenPerson" }),
      event("omitted", {
        primaryCodexId: "omitted",
        title: "long ".repeat(400),
      }),
    ],
    participants,
    resultTokenCap: 850,
  };

  const stateWorld: World = {
    ...world,
    nodes: [
      scene("s3", "a2", {
        chronicleStartTime: 3,
        chronicleStartGranularity: "day",
      }),
    ],
    names: { ...world.names, otherPlace: "Place", visitor: "Visitor" },
    events: [
      ...world.events!,
      event("old", {
        primaryCodexId: "visitor",
        locationCodexId: "otherPlace",
        startTime: 1,
      }),
      event("latest", {
        primaryCodexId: "visitor",
        locationCodexId: "hiddenPlace",
        startTime: 2,
      }),
      event("unnamed", {
        primaryCodexId: "idOnly",
        locationCodexId: "missingPlace",
        startTime: 3,
      }),
      event("future", {
        primaryCodexId: "omitted",
        locationCodexId: "otherPlace",
        startTime: 4,
      }),
    ],
  };

  it.each([
    ["list_events", {}],
    ["get_chronicle_state", { sceneId: "s3" }],
    ["get_event_detail", { eventId: "event" }],
    ["get_character_timeline", { codexId: "primary" }],
    ["get_character_timeline", { codexId: "idOnly" }],
  ] as const)(
    "%s %j: output references and only those references are recorded",
    async (name, params) => {
      const c = makeCtx(name === "get_chronicle_state" ? stateWorld : world);
      const decide = vi.fn(
        (ids: readonly string[]) =>
          new Set(ids.filter((id) => id.startsWith("hidden"))),
      );
      c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) =>
        decide(ids),
      );
      c.chronicle.listHiddenCodexIdsWithEvidence.mockImplementation(
        async (_p, ids) => {
          const hidden = decide(ids);
          return {
            hidden,
            evidence: {
              rows: ids.map((id) => ({ id, version: 2 })),
              texts: new Map(
                ids
                  .filter((id) => !hidden.has(id))
                  .map((id) => [
                    id,
                    id === "primary"
                      ? { released: true, appliedPhaseIds: ["phase"] }
                      : { released: false },
                  ]),
              ),
              phases: [{ id: "phase", version: 7 }],
            },
          };
        },
      );
      const plain = await c.executors[name](params);
      expect(c.chronicle.getCodexNames).toHaveBeenCalledTimes(1);
      expect(c.chronicle.getCodexNameRows).not.toHaveBeenCalled();
      expect(c.chronicle.listHiddenCodexIdsWithEvidence).not.toHaveBeenCalled();
      expect(decide).toHaveBeenCalledTimes(1);
      const { exposure, ...recorded } = await c.executors[name](
        params,
        undefined,
        true,
      );
      expect(recorded).toEqual(plain);
      expect(JSON.stringify(recorded)).toBe(JSON.stringify(plain));
      expect(c.chronicle.getCodexNames).toHaveBeenCalledTimes(1);
      expect(c.chronicle.getCodexNameRows).toHaveBeenCalledTimes(1);
      expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledTimes(1);
      expect(c.chronicle.listHiddenCodexIdsWithEvidence).toHaveBeenCalledTimes(
        1,
      );
      expect(decide).toHaveBeenCalledTimes(2);
      expect(decide.mock.calls[0]).toEqual(decide.mock.calls[1]);

      const ids = new Set<string>();
      if (name === "list_events") {
        const { events } = recorded.content as {
          events: { id: string; primaryCharacter: string | null }[];
        };
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "event",
              primaryCharacter: "Same name",
            }),
            expect.objectContaining({
              id: "no-primary",
              primaryCharacter: null,
            }),
            expect.objectContaining({
              id: "hidden-primary",
              primaryCharacter: null,
            }),
          ]),
        );
        expect(events.map(({ id }) => id)).not.toContain("omitted");
        for (const output of events) {
          if (output.primaryCharacter !== null)
            ids.add(
              world.events!.find(({ id }) => id === output.id)!.primaryCodexId!,
            );
        }
      } else if (name === "get_event_detail") {
        const content = recorded.content as {
          id: string;
          primaryCharacter: string | null;
          location: string | null;
          participants: { codexId: string; name: string | null }[];
        };
        expect(content).toMatchObject({
          primaryCharacter: "Same name",
          location: "Place",
          participants: [
            { codexId: "withName", name: "Witness" },
            { codexId: "idOnly", name: null },
          ],
        });
        const row = world.events!.find(({ id }) => id === content.id)!;
        if (content.primaryCharacter !== null) ids.add(row.primaryCodexId!);
        if (content.location !== null) ids.add(row.locationCodexId!);
        for (const participant of content.participants)
          ids.add(participant.codexId);
      } else if (name === "get_chronicle_state") {
        const { characters } = recorded.content as {
          characters: { codexId: string; location: string | null }[];
        };
        expect(
          Object.fromEntries(
            characters.map(({ codexId, location }) => [codexId, location]),
          ),
        ).toEqual({
          primary: "Place",
          withName: "Place",
          visitor: null,
          idOnly: null,
        });
        for (const { codexId } of characters) ids.add(codexId);
        ids.add("place");
        expect(exposure).toHaveLength(ids.size);
        for (const port of [
          c.chronicle.getEvents,
          c.chronicle.listParticipants,
          c.chronicle.getSceneEvents,
          c.chronicle.getCalendar,
          c.chronicle.listRelations,
          c.chronicle.getReadingOrder,
        ]) {
          expect(port.mock.calls[0]).toBeDefined();
          expect(port.mock.calls).toEqual([
            port.mock.calls[0],
            port.mock.calls[0],
          ]);
        }
      } else {
        expect(recorded.content).toMatchObject({
          character: world.names![params.codexId] ?? params.codexId,
        });
        ids.add(params.codexId);
      }
      expect(new Set(exposure?.map(({ entryId }) => entryId))).toEqual(ids);
      for (const item of exposure ?? []) {
        expect(item).toEqual({
          entryId: item.entryId,
          entryVersion: item.entryId === "idOnly" ? 2 : 1,
          released: item.entryId === "primary",
          appliedPhases:
            item.entryId === "primary"
              ? [{ phaseId: "phase", phaseVersion: 7 }]
              : [],
        });
      }
    },
  );

  it("records the location version read before a rename during visibility resolution", async () => {
    const c = makeCtx(stateWorld);
    const place = { id: "place", name: "Old", version: 1 };
    c.chronicle.getCodexNameRows.mockResolvedValue([place]);
    const decide =
      c.chronicle.listHiddenCodexIdsWithEvidence.getMockImplementation()!;
    c.chronicle.listHiddenCodexIdsWithEvidence.mockImplementation(
      async (p, ids) => {
        place.name = "New";
        place.version = 2;
        return decide(p, ids);
      },
    );
    const result = await c.executors.get_chronicle_state({}, undefined, true);
    expect(result.content).toMatchObject({
      characters: expect.arrayContaining([
        expect.objectContaining({ codexId: "primary", location: "Old" }),
      ]),
    });
    expect(result.exposure).toContainEqual(
      expect.objectContaining({ entryId: "place", entryVersion: 1 }),
    );
  });

  it.each([{ activeSceneId: null }, { events: [] }])(
    "only records a confirmed empty state on request: %j",
    async (empty) => {
      const c = makeCtx({ ...world, ...empty });
      const plain = await c.executors.get_chronicle_state({});
      expect(plain.content).toBeNull();
      expect(plain).not.toHaveProperty("exposure");
      expect(
        await c.executors.get_chronicle_state({}, undefined, true),
      ).toEqual({ ...plain, exposure: [] });
      expect(c.chronicle.getEvents).toHaveBeenCalledTimes(
        "events" in empty ? 2 : 0,
      );
      for (const [key, port] of Object.entries(c.chronicle)) {
        if (key !== "getEvents") expect(port).not.toHaveBeenCalled();
      }
    },
  );

  it.each(
    ["gone", "folder", "note"].flatMap((sceneId) =>
      [[], world.events!].map((events) => ({ sceneId, events })),
    ),
  )(
    "uses the plain path for an invalid requested scene: $sceneId ($events.length events)",
    async ({ sceneId, events }) => {
      const c = makeCtx({
        ...world,
        events,
        nodes: [
          ...NODES,
          scene("folder", "a3", { nodeType: "folder" }),
          scene("note", "a4", { nodeType: "note" }),
        ],
      });
      const params = { sceneId };
      const plain = await c.executors.get_chronicle_state(params);
      const recorded = await c.executors.get_chronicle_state(
        params,
        undefined,
        true,
      );
      expect(JSON.stringify(recorded)).toBe(JSON.stringify(plain));
      expect(recorded).not.toHaveProperty("exposure");
      expect(c.chronicle.getCodexNameRows).not.toHaveBeenCalled();
      expect(c.chronicle.listHiddenCodexIdsWithEvidence).not.toHaveBeenCalled();
    },
  );

  describe("state at the exposure import boundary", () => {
    const params = { sceneId: "s3" };

    it.each([
      ["s3", "s1"],
      [null, "s3"],
    ])(
      "uses the live scene without recording after a change from %s to %s",
      async (from, to) => {
        const c = makeCtx({ ...stateWorld, activeSceneId: from });
        const plain = await c.executors.get_chronicle_state({});
        const initial = c.getTreeState();
        const pending = c.executors.get_chronicle_state({}, undefined, true);
        c.getTreeState.mockReturnValue({ ...initial, activeSceneId: to });
        const result = await pending;
        expect(result.content).not.toEqual(plain.content);
        expect(result).toStrictEqual(await c.executors.get_chronicle_state({}));
        expect(result).not.toHaveProperty("exposure");
      },
    );

    it.each([
      { restore: false, empty: false },
      { restore: true, empty: false },
      { restore: true, empty: true },
    ])(
      "omits exposure for an archived scene (restored: $restore, no events: $empty)",
      async ({ restore, empty }) => {
        // listNodes / readTreeRows only return rows with archived_at IS NULL.
        const rows = [
          scene("s1", "a0"),
          scene("s3", "a2", { archivedAt: "2026-01-01" }),
        ];
        const nodes = rows.filter((node) => node.archivedAt == null);
        const input = {
          ...stateWorld,
          activeSceneId: "s1",
          nodes,
          events: empty ? [] : stateWorld.events,
        };
        const liveNodes = restore ? [...nodes, ...stateWorld.nodes!] : nodes;
        const plain = await makeCtx({
          ...input,
          nodes: liveNodes,
        }).executors.get_chronicle_state(params);
        const c = makeCtx(input);
        const initial = c.getTreeState();
        const pending = c.executors.get_chronicle_state(
          params,
          undefined,
          true,
        );
        const started = c.chronicle.getEvents.mock.calls.length;
        if (restore) {
          c.getTreeState.mockReturnValue({
            ...initial,
            nodes: liveNodes,
          });
        }
        const result = await pending;
        expect(result).not.toHaveProperty("exposure");
        expect(result).toStrictEqual(plain);
        expect(started).toBe(1); // No wait for the recorder on an initial mismatch.
        expect(c.chronicle.getCodexNameRows).not.toHaveBeenCalled();
        expect(
          c.chronicle.listHiddenCodexIdsWithEvidence,
        ).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      "uses live nodes without recording after removal (restored during getEvents: %s)",
      async (restore) => {
        const c = makeCtx(stateWorld);
        const removed: CoreTreeNode[] = [];
        const nodes = restore ? c.nodes : removed;
        const plain = await makeCtx({
          ...stateWorld,
          nodes,
        }).executors.get_chronicle_state(params);
        const initial = c.getTreeState();
        c.chronicle.getEvents.mockImplementationOnce(async () => {
          if (restore) c.getTreeState.mockReturnValue(initial);
          return stateWorld.events!;
        });
        const pending = c.executors.get_chronicle_state(
          params,
          undefined,
          true,
        );
        c.getTreeState.mockReturnValue({ ...initial, nodes: removed });
        expect(await pending).toStrictEqual(plain);
        expect(c.chronicle.getReadingOrder.mock.calls[0]![0]).toBe(nodes);
      },
    );

    it("keeps each call's arguments but reads live nodes across concurrent calls", async () => {
      const c = makeCtx(stateWorld);
      const initial = c.getTreeState();
      const input = { ...params };
      const first = c.executors.get_chronicle_state(input, undefined, true);
      input.sceneId = "s1";
      const nodes = [
        ...NODES.slice(0, 2),
        scene("s3", "a2", {
          chronicleStartTime: 8,
          chronicleStartGranularity: "day",
        }),
      ];
      c.getTreeState.mockReturnValue({ ...initial, nodes });
      const second = c.executors.get_chronicle_state(input, undefined, true);
      const original = await makeCtx(stateWorld).executors.get_chronicle_state(
        params,
        undefined,
        true,
      );
      const live = makeCtx({ ...stateWorld, nodes }).executors;
      const firstResult = await live.get_chronicle_state(params);
      const next = await live.get_chronicle_state(input, undefined, true);
      expect(original.exposure).toBeDefined();
      expect(next.exposure).toBeDefined();
      expect(original.content).not.toEqual(firstResult.content);
      expect(firstResult.content).not.toEqual(next.content);
      expect(await first).toStrictEqual(firstResult);
      expect(await second).toStrictEqual(next);
      c.getTreeState.mockReturnValue(initial);
      expect(
        await c.executors.get_chronicle_state(params, undefined, true),
      ).toStrictEqual(original);
    });

    it.each([null, "s3"])(
      "checks the tree once before import and rejects a project switch before any reads (active: %s)",
      async (activeSceneId) => {
        const c = makeCtx({ activeSceneId });
        const pending = c.executors.get_chronicle_state({}, undefined, true);
        const reads = c.getTreeState.mock.calls.length;
        c.getTreeState.mockReturnValue({
          projectId: "p2",
          activeSceneId,
          nodes: NODES,
        });
        await expect(pending).rejects.toBeInstanceOf(CoreProjectRequiredError);
        expect(reads).toBe(1);
        expect(portCalls(c)).toBe(0);
      },
    );
  });

  describe.each([
    ["project switch", { projectId: "p2" }],
    ["removed scene", { nodes: [] }],
    ["replaced scene", { nodes: [scene("s3", "a2", { nodeType: "note" })] }],
  ] as const)("state exposure after a %s", (_reason, change) => {
    const params = { sceneId: "s3" };

    it("does not record an empty event read", async () => {
      const c = makeCtx();
      const plain = await c.executors.get_chronicle_state(params);
      expect(c.log).toEqual(["getTreeState", "getEvents"]);
      c.chronicle.getEvents.mockImplementationOnce(async () => {
        c.getTreeState.mockReturnValue({ ...c.getTreeState(), ...change });
        return [];
      });
      expect(
        await c.executors.get_chronicle_state(params, undefined, true),
      ).toStrictEqual(plain);
    });

    it("does not resume recording if the tree recovers after the event read", async () => {
      const c = makeCtx(stateWorld);
      const plain = await c.executors.get_chronicle_state(params);
      const initial = c.getTreeState();
      c.chronicle.getEvents.mockImplementationOnce(async () => {
        c.getTreeState.mockReturnValue({ ...initial, ...change });
        return stateWorld.events!;
      });
      c.chronicle.getCalendar.mockImplementationOnce(async () => {
        c.getTreeState.mockReturnValue(initial);
        return CALENDAR;
      });
      expect(
        await c.executors.get_chronicle_state(params, undefined, true),
      ).toStrictEqual(plain);
    });

    it.each([false, true])(
      "checks the tree after the parallel reads even if it recovers before the result (record: %s)",
      async (record) => {
        const c = makeCtx(stateWorld);
        const initial = c.getTreeState();
        const changed = { ...initial, ...change };
        c.chronicle.getCalendar.mockImplementationOnce(async () => {
          c.getTreeState.mockReturnValueOnce(changed);
          return CALENDAR;
        });
        const result = await c.executors.get_chronicle_state(
          params,
          undefined,
          record,
        );
        const nodes = changed.nodes;
        expect(c.chronicle.getReadingOrder.mock.calls[0]![0]).toBe(nodes);
        const plain = makeCtx({ ...stateWorld, nodes: [...nodes] });
        expect(result).toStrictEqual(
          await plain.executors.get_chronicle_state(params),
        );
        expect(result).not.toHaveProperty("exposure");
      },
    );

    it("keeps the snapshot but omits exposure after a change during visibility", async () => {
      const c = makeCtx(stateWorld);
      const plain = await c.executors.get_chronicle_state(params);
      const visibility = c.chronicle.listHiddenCodexIdsWithEvidence;
      const decide = visibility.getMockImplementation()!;
      visibility.mockImplementationOnce(async (p, ids) => {
        c.getTreeState.mockReturnValue({ ...c.getTreeState(), ...change });
        return decide(p, ids);
      });
      expect(
        await c.executors.get_chronicle_state(params, undefined, true),
      ).toStrictEqual(plain);
    });
  });

  it("checks the project at completion even with an implicit scene and no Codex candidates", async () => {
    const c = makeCtx({ events: [event("event")] });
    const plain = await c.executors.get_chronicle_state({});
    expect(
      await c.executors.get_chronicle_state({}, undefined, true),
    ).toStrictEqual({ ...plain, exposure: [] });
    const order = c.chronicle.getReadingOrder.getMockImplementation()!;
    c.chronicle.getReadingOrder.mockImplementationOnce((nodes) => {
      c.getTreeState.mockReturnValue({ ...c.getTreeState(), projectId: "p2" });
      return order(nodes);
    });
    expect(
      await c.executors.get_chronicle_state({}, undefined, true),
    ).toStrictEqual(plain);
    expect(c.chronicle.listHiddenCodexIdsWithEvidence).not.toHaveBeenCalled();
  });

  it("keeps the version from before visibility, so a concurrent rename is stripped on resume", async () => {
    const c = makeCtx(world);
    const cached = { id: "primary", name: "Old", version: 1 };
    c.chronicle.getCodexNameRows.mockResolvedValue([cached]);
    const decide =
      c.chronicle.listHiddenCodexIdsWithEvidence.getMockImplementation()!;
    c.chronicle.listHiddenCodexIdsWithEvidence.mockImplementation(
      async (p, ids) => {
        cached.name = "New";
        cached.version = 2;
        return decide(p, ids);
      },
    );
    const result = await c.executors.get_character_timeline(
      { codexId: "primary" },
      undefined,
      true,
    );
    expect(result.content).toMatchObject({ character: "Old" });
    expect(result.exposure).toMatchObject([
      { entryId: "primary", entryVersion: 1 },
    ]);
    expect(
      judgeResume(
        {
          anchorSceneId: "s3",
          complete: true,
          items: result.exposure!.map((item) => ({
            ...item,
            source: "tool",
            toolCallId: "timeline",
          })),
        },
        {
          entries: [
            {
              id: "primary",
              version: 2,
              contextMode: "always",
              summary: null,
              content: "",
            },
          ],
          phases: [],
          sceneTimeIndex: {
            ...buildSceneTimeIndex([]),
            readingOrder: new Map([["s3", 0]]),
            liveSceneCount: 1,
          },
          resolutionMode: { kind: "resolved", mode: "reading" },
        },
      ),
    ).toEqual({ kind: "strip", toolCallIds: ["timeline"] });
  });

  it("records an empty exposure for a hidden or missing subject and omits a hidden location", async () => {
    const c = makeCtx(world);
    c.chronicle.listHiddenCodexIdsWithEvidence.mockImplementation(
      async (_p, ids) => ({
        hidden: new Set(ids),
        evidence: { rows: [], texts: new Map(), phases: [] },
      }),
    );
    for (const codexId of ["hiddenPerson", "missing"]) {
      expect(
        await c.executors.get_character_timeline({ codexId }, undefined, true),
      ).toMatchObject({
        content: null,
        summary: "Character not found",
        exposure: [],
      });
    }
    expect(
      await c.executors.get_event_detail(
        { eventId: "no-primary" },
        undefined,
        true,
      ),
    ).toMatchObject({
      content: { primaryCharacter: null, location: null },
      exposure: [],
    });
  });

  it.each(["version", "phaseVersion", "phaseLimit", "noEvidence"] as const)(
    "keeps the result but omits incomplete exposure: %s",
    async (missing) => {
      const c = makeCtx({
        names: { primary: "Same name" },
        events: [event("event", { primaryCodexId: "primary", startTime: 1 })],
        sceneEvents: [{ sceneId: "s3", eventId: "event" }],
      });
      if (missing === "version")
        c.chronicle.getCodexNameRows.mockResolvedValue([
          { id: "primary", name: "Same name", version: NaN },
        ]);
      const phases = Array.from(
        { length: missing === "phaseLimit" ? MAX_APPLIED_PHASES + 1 : 1 },
        (_, i) => ({ id: `phase-${i}`, version: 1 }),
      );
      c.chronicle.listHiddenCodexIdsWithEvidence.mockResolvedValue({
        hidden: new Set(),
        evidence:
          missing === "noEvidence"
            ? undefined
            : {
                rows: [{ id: "primary", version: 2 }],
                texts: new Map([
                  [
                    "primary",
                    {
                      released: true,
                      appliedPhaseIds: phases.map(({ id }) => id),
                    },
                  ],
                ]),
                phases: missing === "phaseVersion" ? [] : phases,
              },
      });
      const result = await c.executors.get_character_timeline(
        { codexId: "primary" },
        undefined,
        true,
      );
      expect(result.content).toMatchObject({ character: "Same name" });
      expect(result).not.toHaveProperty("exposure");
      const state = await c.executors.get_chronicle_state({}, undefined, true);
      expect(state.content).toMatchObject({
        characters: [{ codexId: "primary", name: "Same name" }],
      });
      expect(state).not.toHaveProperty("exposure");
    },
  );

  it("does not turn too many exposed participants into a complete record", async () => {
    const c = makeCtx({
      events: [event("event")],
      participants: Array.from({ length: MAX_EXPOSURE_ITEMS + 1 }, (_, i) => ({
        eventId: "event",
        codexEntryId: `entry-${i}`,
        role: null,
      })),
    });
    const result = await c.executors.get_event_detail(
      { eventId: "event" },
      undefined,
      true,
    );
    expect(result).not.toHaveProperty("exposure");
  });

  it("does not turn a visibility error or missing project into a successful exposure", async () => {
    const c = makeCtx(world);
    const error = new Error("visibility unavailable");
    c.chronicle.listHiddenCodexIdsWithEvidence.mockRejectedValue(error);
    await expect(
      c.executors.get_character_timeline(
        { codexId: "primary" },
        undefined,
        true,
      ),
    ).rejects.toBe(error);
    await expect(
      c.executors.get_chronicle_state({}, undefined, true),
    ).rejects.toBe(error);
    const noProject = makeCtx({ projectId: "" });
    await expect(
      noProject.executors.list_events({}, undefined, true),
    ).rejects.toBeInstanceOf(CoreProjectRequiredError);
    expect(noProject.chronicle.getCodexNameRows).not.toHaveBeenCalled();
  });
});

describe("budgeted chronicle lists", () => {
  const largeTitle = '「昔の出来事」"🦉'.repeat(100);

  it("counts only matching kinds and uses date spans for month, year and undated rows", async () => {
    const world: World = {
      resultTokenCap: 500,
      nodes: [
        scene("s3", "a2", {
          chronicleStartTime: 800,
          chronicleStartGranularity: "day",
        }),
      ],
      events: [
        event("omit-year", {
          startTime: 10,
          startGranularity: "year",
          title: largeTitle,
        }),
        event("omit-month", {
          startTime: 30,
          startGranularity: "month",
          title: largeTitle,
        }),
        event("kept", { startTime: 800 }),
        event("omit-undated", {
          startTime: 0,
          startGranularity: "none",
          title: largeTitle,
        }),
        event("filtered-birth", {
          kind: "birth",
          startTime: 0,
          title: largeTitle,
        }),
      ],
    };
    const result = await makeCtx(world).executors.list_events({
      kind: "generic",
    });
    expect(result.content).toMatchObject({
      omitted: { earlier: 2, later: 0, undated: 1 },
      events: [{ id: "kept", position: "concurrent" }],
    });
    // 履歴の件数は、省く前の数。
    expect(result.summary).toBe("4 events");
    expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
    expect(JSON.stringify(result)).not.toMatch(/omit-|filtered-birth/u);
  });

  it("keeps linked events first even when the current scene has no date", async () => {
    const result = await makeCtx({
      resultTokenCap: 420,
      events: [
        event("dated", { startTime: 50, title: largeTitle }),
        event("linked"),
      ],
      sceneEvents: [{ sceneId: "s3", eventId: "linked" }],
    }).executors.list_events({});
    expect(result.content).toMatchObject({
      currentScene: { time: { source: "none" } },
      omitted: { earlier: 0, later: 1, undated: 0 },
      events: [{ id: "linked", position: "current" }],
    });
  });

  it("calculates each age before dropping the birth row", async () => {
    const world: World = {
      names: { c1: "Alice" },
      events: [
        event("omitted-birth", {
          kind: "birth",
          startTime: 0,
          primaryCodexId: "c1",
          title: largeTitle,
        }),
        event("kept", { startTime: 720, primaryCodexId: "c1" }),
      ],
      sceneEvents: [{ sceneId: "s3", eventId: "kept" }],
    };
    const params = { codexId: "c1" };
    const full = await makeCtx(world).executors.get_character_timeline(params);
    const result = await makeCtx({
      ...world,
      resultTokenCap: 500,
    }).executors.get_character_timeline(params);
    expect(full.content).toMatchObject({
      events: [
        { id: "omitted-birth", ageAtEvent: 0 },
        { id: "kept", ageAtEvent: 2 },
      ],
    });
    expect(result.content).toMatchObject({
      character: "Alice",
      omitted: { earlier: 1, later: 0, undated: 0 },
      events: [{ id: "kept", ageAtEvent: 2 }],
    });
    expect(result.summary).toBe("2 events for Alice");
    expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
    expect(JSON.stringify(result)).not.toContain("omitted-birth");
  });
});

/** The ports of the four tools, in one place: a tool that has no project must touch none of them. */
function portCalls(c: ReturnType<typeof makeCtx>): number {
  return Object.values(c.chronicle).reduce(
    (n, fn) => n + fn.mock.calls.length,
    0,
  );
}

describe("revealScene marks on the four chronicle read tools", () => {
  const run = async (
    tool: "list_events" | "get_event_detail" | "get_character_timeline",
    activeSceneId: string | null,
    revealSceneId: string | null = "s2",
    nodes = NODES,
  ) => {
    const c = makeCtx({
      activeSceneId,
      nodes,
      events: [event("e1", { primaryCodexId: "c1", revealSceneId })],
    });
    const result =
      tool === "list_events"
        ? await c.executors.list_events({})
        : tool === "get_event_detail"
          ? await c.executors.get_event_detail({ eventId: "e1" })
          : await c.executors.get_character_timeline({ codexId: "c1" });
    const item =
      tool === "get_event_detail"
        ? (result.content as Record<string, unknown> | null)
        : (result.content as { events: Array<Record<string, unknown>> })
            .events[0];
    return { item, c };
  };

  it.each([
    ["list_events", "s1", false],
    ["get_event_detail", "s1", false],
    ["get_character_timeline", "s1", false],
    ["list_events", "s2", true],
    ["get_event_detail", "s2", true],
    ["get_character_timeline", "s2", true],
    ["list_events", null, undefined],
    ["get_event_detail", null, undefined],
    ["get_character_timeline", null, undefined],
  ] as const)(
    "%s at %s marks disclosure as %s",
    async (tool, activeSceneId, revealed) => {
      const { item } = await run(tool, activeSceneId);
      expect(item?.revealScene).toEqual(
        revealed === undefined
          ? { id: "s2", title: "scene-s2" }
          : { id: "s2", title: "scene-s2", revealedToReader: revealed },
      );
    },
  );

  it.each([
    "list_events",
    "get_event_detail",
    "get_character_timeline",
  ] as const)(
    "%s omits an archived or missing disclosure scene",
    async (tool) => {
      for (const [revealSceneId, nodes] of [
        [
          "s2",
          [NODES[0]!, scene("s2", "a1", { archivedAt: "archived" }), NODES[2]!],
        ],
        ["missing", NODES],
      ] as const) {
        const { item } = await run(tool, "s3", revealSceneId, [...nodes]);
        expect(item && Object.hasOwn(item, "revealScene")).toBe(false);
      }
    },
  );

  it.each([
    "list_events",
    "get_event_detail",
    "get_character_timeline",
  ] as const)(
    "%s omits revealScene without a disclosure scene and reads the position context once",
    async (tool) => {
      const { item, c } = await run(tool, "s3", null);
      expect(item && Object.hasOwn(item, "revealScene")).toBe(false);
      expect(c.chronicle.getReadingOrder).toHaveBeenCalledTimes(1);
      expect(c.getTreeState).toHaveBeenCalledTimes(2);
    },
  );
});

describe("the table of the chronicle tools", () => {
  it("has the four tools, and none of them is in the 11-tool table of the database-reading core", () => {
    expect([...CHRONICLE_READ_TOOL_NAMES]).toEqual([
      "list_events",
      "get_event_detail",
      "get_character_timeline",
      "get_chronicle_state",
    ]);
    const c = makeCtx();
    expect(Object.keys(c.executors)).toEqual([...CHRONICLE_READ_TOOL_NAMES]);
    for (const name of CHRONICLE_READ_TOOL_NAMES) {
      expect((CORE_READ_TOOL_NAMES as readonly string[]).includes(name)).toBe(
        false,
      );
    }
    expect(Object.isFrozen(c.executors)).toBe(true);
  });

  it("making the executors reads nothing from the ports", () => {
    const c = makeCtx();
    expect(portCalls(c)).toBe(0);
    expect(c.getTreeState).not.toHaveBeenCalled();
  });
});

describe("positions relative to the current scene", () => {
  const events = [
    event("undated", { ordinal: "a0", primaryCodexId: "c1" }),
    event("linked-later", {
      ordinal: "a1",
      startTime: 40,
      primaryCodexId: "c1",
    }),
    event("earlier", {
      ordinal: "a2",
      startTime: 10,
      primaryCodexId: "c1",
    }),
  ];
  const sceneEvents = [{ sceneId: "s2", eventId: "linked-later" }];

  it("sorts both lists by story time, with a future linked event marked current", async () => {
    const { executors } = makeCtx({
      events,
      sceneEvents,
      nodes: [
        NODES[0]!,
        scene("s2", "a1", {
          chronicleStartTime: 20,
          chronicleStartGranularity: "day",
        }),
      ],
      activeSceneId: "s2",
    });
    for (const result of [
      await executors.list_events({}),
      await executors.get_character_timeline({ codexId: "c1" }),
    ]) {
      expect(result.content).toMatchObject({
        currentScene: { id: "s2", time: { source: "scene", startTime: 20 } },
        events: [
          { id: "earlier", position: "before" },
          { id: "linked-later", position: "current" },
          { id: "undated", position: "unknown" },
        ],
      });
    }
    const { content } = await executors.get_event_detail({
      eventId: "linked-later",
    });
    expect(content).toMatchObject({ position: "current" });
  });

  it.each([null, "missing"])(
    "returns unknown positions with no matching scene (%s)",
    async (activeSceneId) => {
      const { executors } = makeCtx({ events, sceneEvents, activeSceneId });
      for (const result of [
        await executors.list_events({}),
        await executors.get_character_timeline({ codexId: "c1" }),
      ]) {
        expect(result.content).toMatchObject({
          currentScene: null,
          events: [
            { position: "unknown" },
            { position: "unknown" },
            { position: "unknown" },
          ],
        });
      }
      const { content } = await executors.get_event_detail({
        eventId: "linked-later",
      });
      expect(content).toMatchObject({
        currentScene: null,
        position: "unknown",
      });
    },
  );

  it("treats a linked scene outside the reading order (archived) as no current scene", async () => {
    const { executors } = makeCtx({
      events,
      sceneEvents,
      nodes: [NODES[0]!, scene("s2", "a1", { archivedAt: "archived" })],
      activeSceneId: "s2",
    });
    const { content } = await executors.list_events({});
    expect(content).toMatchObject({
      currentScene: null,
      events: [
        { position: "unknown" },
        { position: "unknown" },
        { position: "unknown" },
      ],
    });
  });

  it("marks same-day events concurrent against the scene's own date, in ordinal order", async () => {
    const { executors } = makeCtx({
      // The ids sort the other way round than the ordinals.
      events: [
        event("alpha", { ordinal: "a2", startTime: 20 }),
        event("omega", { ordinal: "a1", startTime: 20 }),
      ],
      nodes: [
        NODES[0]!,
        scene("s2", "a1", {
          chronicleStartTime: 20,
          chronicleStartGranularity: "day",
        }),
      ],
      activeSceneId: "s2",
    });
    const { content } = await executors.list_events({});
    expect(content).toMatchObject({
      currentScene: { time: { source: "scene", startTime: 20 } },
      events: [
        { id: "omega", position: "concurrent" },
        { id: "alpha", position: "concurrent" },
      ],
    });
  });

  it("marks an overlapping event before when the current date is borrowed", async () => {
    const { executors } = makeCtx({
      activeSceneId: "s2",
      events: [
        event("anchor", { ordinal: "a1", startTime: 20 }),
        event("overlap", { ordinal: "a2", startTime: 20 }),
      ],
      sceneEvents: [{ sceneId: "s1", eventId: "anchor" }],
    });
    const { content } = await executors.list_events({});
    expect(content).toMatchObject({
      currentScene: { time: { source: "proxy", startTime: 20 } },
      events: [
        { id: "anchor", position: "before" },
        { id: "overlap", position: "before" },
      ],
    });
  });

  it("uses the same proxy date as the snapshot from an event outside both filters", async () => {
    const { executors } = makeCtx({
      activeSceneId: "s2",
      lang: "en",
      events: [
        event("anchor", { startTime: 20, kind: "birth", precision: "approx" }),
        events[1]!,
      ],
      sceneEvents: [{ sceneId: "s1", eventId: "anchor" }],
    });
    const snapshot = await executors.get_chronicle_state({});
    const { formattedDate } = (
      snapshot.content as { time: { formattedDate: string } }
    ).time;
    expect(formattedDate).toBeTruthy();
    for (const result of [
      await executors.list_events({ kind: "generic" }),
      await executors.get_character_timeline({ codexId: "c1" }),
    ]) {
      expect(result.content).toMatchObject({
        currentScene: {
          id: "s2",
          title: "scene-s2",
          time: {
            source: "proxy",
            startTime: 20,
            formattedDate,
            precision: "approx",
          },
        },
        events: [{ id: "linked-later", position: "after" }],
      });
    }
  });
});

describe("the project is checked before the arguments and before any read", () => {
  // `projectId: ""` is the empty project; the arguments are missing too, so a
  // tool that looked at them first would answer "… is required" instead.
  it.each(CHRONICLE_READ_TOOL_NAMES)(
    "%s throws CoreProjectRequiredError and touches no data port (empty or blank project)",
    async (tool) => {
      for (const projectId of ["", "   "]) {
        const c = makeCtx({ projectId, events: [event("e1")] });
        await expect(c.executors[tool]({})).rejects.toBeInstanceOf(
          CoreProjectRequiredError,
        );
        expect(portCalls(c)).toBe(0);
      }
    },
  );

  it("takes the project from the tree state at the moment of the call (a getter, never captured earlier)", async () => {
    const c = makeCtx({ events: [event("e1")] });
    await c.executors.list_events({});
    expect(c.chronicle.getEvents).toHaveBeenCalledWith("p1");
    for (const fn of [
      c.chronicle.getCodexNames,
      c.chronicle.getCalendar,
      c.chronicle.getSceneEvents,
    ]) {
      expect(fn).toHaveBeenCalledWith("p1");
    }
    expect(c.chronicle.listHiddenCodexIds).not.toHaveBeenCalled();
  });
});

describe("list_events", () => {
  const world: World = {
    events: [
      event("e1", {
        ordinal: "a0",
        kind: "birth",
        startTime: 10,
        startGranularity: "day",
        primaryCodexId: "c1",
      }),
      event("e2", { ordinal: "a1", kind: "death", primaryCodexId: "c-gone" }),
      event("e3", { ordinal: "a2", kind: "generic", precision: "unknown" }),
    ],
    names: { c1: "Alice" },
  };

  it("lists all events with the key order of the renderer's result", async () => {
    const c = makeCtx(world);
    const r = await c.executors.list_events({});
    expect(r.name).toBe("list_events");
    expect(r.summary).toBe("3 events");
    const content = r.content as { events: Array<Record<string, unknown>> };
    expect(content.events.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
    expect(content.events[2]!.precision).toBe("unknown");
    expect(Object.keys(content.events[0]!)).toEqual([
      "id",
      "title",
      "kind",
      "ordinal",
      "startTime",
      "startDate",
      "primaryCharacter",
      "precision",
      "position",
    ]);
    expect(Object.keys(content)).toEqual(["currentScene", "events"]);
    expect(r.tokensUsed).toBe(JSON.stringify(r.content).length);
  });

  it("names the primary character, and null for a name the project has not got or no character", async () => {
    const r = await makeCtx(world).executors.list_events({});
    const events = (r.content as { events: Array<Record<string, unknown>> })
      .events;
    expect(events.map((e) => e.primaryCharacter)).toEqual([
      "Alice",
      null,
      null,
    ]);
  });

  it("keeps an event whose primary character is hidden and replaces only the name with null", async () => {
    const hiddenWorld: World = {
      events: [
        event("e-hidden-person", { primaryCodexId: "c1" }),
        event("e-hidden-person-again", { primaryCodexId: "c1" }),
      ],
      names: { c1: "Alice" },
    };
    const baseline = await makeCtx(hiddenWorld).executors.list_events({});
    expect(
      (
        baseline.content as {
          events: Array<{ primaryCharacter: string | null }>;
        }
      ).events.map((e) => e.primaryCharacter),
    ).toEqual(["Alice", "Alice"]);

    const c = makeCtx(hiddenWorld);
    c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) => {
      c.log.push("listHiddenCodexIds");
      return new Set(ids);
    });
    const r = await c.executors.list_events({});
    const events = (
      r.content as {
        events: Array<{ id: string; primaryCharacter: string | null }>;
      }
    ).events;
    expect(events).toMatchObject([
      { id: "e-hidden-person", primaryCharacter: null },
      { id: "e-hidden-person-again", primaryCharacter: null },
    ]);
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", ["c1"]);
  });

  it("asks the port about an empty-string Codex id too (a row whose id is empty and hidden must not slip through)", async () => {
    const emptyIdWorld: World = {
      events: [event("e-empty", { primaryCodexId: "" })],
      names: { "": "Ghost" },
    };
    // 基準：判定が hidden にしなければ、空文字の id の人物の名前も出る。
    const baseline = await makeCtx(emptyIdWorld).executors.list_events({});
    expect(
      (
        baseline.content as {
          events: Array<{ primaryCharacter: string | null }>;
        }
      ).events[0]?.primaryCharacter,
    ).toBe("Ghost");

    const c = makeCtx(emptyIdWorld);
    c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) => {
      c.log.push("listHiddenCodexIds");
      return new Set(ids);
    });
    const r = await c.executors.list_events({});
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", [""]);
    expect(
      (r.content as { events: Array<{ primaryCharacter: string | null }> })
        .events[0]?.primaryCharacter,
    ).toBeNull();
  });

  it("skips Codex visibility when no event has a primary Codex id", async () => {
    const c = makeCtx({ events: [event("e1")] });
    await c.executors.list_events({});
    expect(c.chronicle.listHiddenCodexIds).not.toHaveBeenCalled();
  });

  it("writes the date with the calendar, and null without a calendar or without a granularity", async () => {
    const withCal = await makeCtx(world).executors.list_events({});
    const dated = (
      withCal.content as { events: Array<Record<string, unknown>> }
    ).events;
    expect(typeof dated[0]!.startDate).toBe("string");
    expect(dated[0]!.startDate).not.toBe("");
    expect(dated[1]!.startDate).toBeNull();
    const noCal = await makeCtx({
      ...world,
      calendar: null,
    }).executors.list_events({});
    expect(
      (noCal.content as { events: Array<Record<string, unknown>> }).events.map(
        (e) => e.startDate,
      ),
    ).toEqual([null, null, null]);
  });

  it("takes the language of the ui for the date, once per call", async () => {
    const ja = makeCtx({ ...world, lang: "ja" });
    const en = makeCtx({ ...world, lang: "en" });
    const a = await ja.executors.list_events({});
    const b = await en.executors.list_events({});
    expect(ja.getUiLanguage).toHaveBeenCalledTimes(1);
    expect(en.getUiLanguage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(a.content)).not.toBe(JSON.stringify(b.content));
  });

  it("filters by kind only for birth, death and generic; any other kind is no filter", async () => {
    const kinds = async (kind: unknown) =>
      (
        (await makeCtx(world).executors.list_events({ kind })).content as {
          events: Array<{ id: string }>;
        }
      ).events.map((e) => e.id);
    expect(await kinds("birth")).toEqual(["e1"]);
    expect(await kinds(" death ")).toEqual(["e2"]);
    expect(await kinds("generic")).toEqual(["e3"]);
    expect(await kinds("other")).toEqual(["e1", "e2", "e3"]);
    expect(await kinds(undefined)).toEqual(["e1", "e2", "e3"]);

    const birthOnly = makeCtx(world);
    await birthOnly.executors.list_events({ kind: "birth" });
    expect(birthOnly.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", [
      "c1",
    ]);
  });

  it("keeps disclosure marks consistent for kind-filtered rows and their detail endpoint", async () => {
    const c = makeCtx({
      events: [
        event("birth", { kind: "birth", revealSceneId: "s3" }),
        event("filtered-generic", { kind: "generic", revealSceneId: "s2" }),
      ],
      sceneEvents: [],
      activeSceneId: "s1",
    });
    const listed = await c.executors.list_events({ kind: "generic" });
    const { events: rows } = listed.content as {
      events: Array<Record<string, unknown>>;
    };
    const row = rows[0];
    const detail = await c.executors.get_event_detail({
      eventId: "filtered-generic",
    });
    expect(row).toMatchObject({
      id: "filtered-generic",
      revealScene: {
        id: "s2",
        title: "scene-s2",
        revealedToReader: false,
      },
    });
    expect(detail.content).toMatchObject({ revealScene: row?.revealScene });
    expect(row?.revealScene).not.toMatchObject({ id: "s3" });
  });

  it("reads the events and position context before checking Codex visibility", async () => {
    const c = makeCtx(world);
    await c.executors.list_events({});
    expect(c.log).toEqual([
      "getTreeState", // the project
      "getEvents",
      "getCodexNames",
      "getCalendar",
      "getSceneEvents",
      "getTreeState",
      "getReadingOrder",
      "listHiddenCodexIds",
    ]);
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", [
      "c1",
      "c-gone",
    ]);
  });
});

describe("event secrecy is retired from the chronicle read tools", () => {
  const secretWorld = (over: World = {}): World => ({
    events: [
      event("open"),
      event("hid", { secret: true, revealSceneId: "s2" }),
      event("never", { secret: true, revealSceneId: null }),
    ],
    sceneEvents: [],
    ...over,
  });
  const ids = async (c: ReturnType<typeof makeCtx>) =>
    (
      (await c.executors.list_events({})).content as {
        events: Array<{ id: string }>;
      }
    ).events.map((e) => e.id);

  it("shows every secret event regardless of reveal, active scene, or reading order", async () => {
    const c = makeCtx(
      secretWorld({ activeSceneId: null, readingOrder: new Map() }),
    );
    expect(await ids(c)).toEqual(["hid", "never", "open"]);
    expect(c.chronicle.listHiddenCodexIds).not.toHaveBeenCalled();
    expect(c.getTreeState).toHaveBeenCalledTimes(2); // project id and position context
    expect(c.chronicle.getReadingOrder).toHaveBeenCalledTimes(1);
    expect(c.chronicle.getSceneEvents).toHaveBeenCalledTimes(1);
  });
});

describe("get_event_detail", () => {
  const detailWorld = (over: World = {}): World => ({
    events: [
      event("e1", {
        note: "n",
        ordinal: "a0",
        startTime: 3,
        startGranularity: "day",
        endTime: 4,
        endGranularity: "day",
        primaryCodexId: "c1",
        locationCodexId: "c2",
        kind: "birth",
      }),
      event("e2", { title: "effect" }),
      event("hid", { title: "hidden", secret: true, revealSceneId: "s3" }),
    ],
    names: { c1: "Alice", c2: "Place", c3: "Bob" },
    participants: [{ eventId: "e1", codexEntryId: "c3", role: "witness" }],
    sceneEvents: [
      { sceneId: "s2", eventId: "e1" },
      { sceneId: "s-gone", eventId: "e1" },
      { sceneId: "s1", eventId: "e2" },
    ],
    relations: [
      { causeId: "e1", effectId: "e2" },
      { causeId: "e2", effectId: "e1" },
      { causeId: "e1", effectId: "hid" },
      { causeId: "e2", effectId: "e2" },
    ],
    activeSceneId: "s2",
    ...over,
  });

  it("場面と出来事の結びの種類は AI に返さない", async () => {
    const c = makeCtx(
      detailWorld({
        sceneEvents: [{ sceneId: "s1", eventId: "e1", kind: "touch" }],
      }),
    );
    const result = await c.executors.get_event_detail({ eventId: "e1" });
    expect(result.content).toMatchObject({ scenes: [{ sceneId: "s1" }] });
    expect(JSON.stringify(result.content)).not.toContain('"touch"');
  });

  it("出来事に結び付けた節点は AI に見せるものだけを返す", async () => {
    const c = makeCtx(
      detailWorld({
        nodes: [
          ...NODES,
          scene("n1", "a3", { nodeType: "note", contextMode: "hidden" }),
          scene("n2", "a4", { nodeType: "note", contextMode: "suppress" }),
        ],
        sceneEvents: ["s1", "n1", "n2"].map((sceneId) => ({
          sceneId,
          eventId: "e1",
        })),
      }),
    );
    const r = await c.executors.get_event_detail({ eventId: "e1" });
    expect(r.content).toMatchObject({
      scenes: [
        { sceneId: "s1", title: "scene-s1" },
        { sceneId: "n2", title: "scene-n2" },
      ],
    });
  });

  it("drops a participant whose Codex id is the empty string when the port says it is hidden", async () => {
    const emptyIdWorld = detailWorld({
      events: [event("e1", { primaryCodexId: "", locationCodexId: "" })],
      names: { "": "Ghost" },
      participants: [{ eventId: "e1", codexEntryId: "", role: "witness" }],
    });
    // 基準：hidden にしなければ、名前・参加者が出る。
    const baseline = await makeCtx(emptyIdWorld).executors.get_event_detail({
      eventId: "e1",
    });
    expect(baseline.content).toMatchObject({
      primaryCharacter: "Ghost",
      participants: [{ codexId: "", name: "Ghost" }],
    });

    const c = makeCtx(emptyIdWorld);
    c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) => {
      c.log.push("listHiddenCodexIds");
      return new Set(ids);
    });
    const r = await c.executors.get_event_detail({ eventId: "e1" });
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", [""]);
    expect(r.content).toMatchObject({
      primaryCharacter: null,
      location: null,
      participants: [],
    });
  });

  it("answers eventId is required AFTER the project check, with no read", async () => {
    const c = makeCtx(detailWorld());
    const r = await c.executors.get_event_detail({ eventId: "  " });
    expect(r).toEqual({
      name: "get_event_detail",
      content: null,
      summary: "eventId is required",
      tokensUsed: 0,
    });
    expect(c.chronicle.getEvents).not.toHaveBeenCalled();
  });

  it("answers Event not found only when the event does not exist, and reads a secret event", async () => {
    const missing = await makeCtx(detailWorld()).executors.get_event_detail({
      eventId: "nope",
    });
    const secret = await makeCtx(detailWorld()).executors.get_event_detail({
      eventId: "hid",
    });
    expect(missing).toEqual({
      name: "get_event_detail",
      content: null,
      summary: "Event not found",
      tokensUsed: 0,
    });
    expect(secret.summary).toBe("Event 'hidden'");
    expect(
      (secret.content as { relations: unknown[] }).relations,
    ).toContainEqual({ cause: "title-e1", effect: "hidden" });
  });

  it("returns the detail with the key order, names, scene titles, and every causal title", async () => {
    const c = makeCtx(detailWorld());
    const r = await c.executors.get_event_detail({ eventId: " e1 " });
    expect(r.summary).toBe("Event 'title-e1'");
    const content = r.content as Record<string, unknown>;
    expect(Object.keys(content)).toEqual([
      "id",
      "title",
      "note",
      "kind",
      "ordinal",
      "startTime",
      "endTime",
      "startMinute",
      "endMinute",
      "startGranularity",
      "endGranularity",
      "startDate",
      "endDate",
      "precision",
      "position",
      "primaryCharacter",
      "location",
      "participants",
      "scenes",
      "relations",
      "currentScene",
    ]);
    expect(content.primaryCharacter).toBe("Alice");
    expect(content.location).toBe("Place");
    expect(content.participants).toEqual([
      { codexId: "c3", name: "Bob", role: "witness" },
    ]);
    expect(content.scenes).toEqual([
      { sceneId: "s2", title: "scene-s2" },
      { sceneId: "s-gone", title: null },
    ]);
    // Causal partners are titles only and are not filtered by event secrecy.
    expect(content.relations).toEqual([
      { cause: "title-e1", effect: "effect" },
      { cause: "effect", effect: "title-e1" },
      { cause: "title-e1", effect: "hidden" },
    ]);
    expect(typeof content.startDate).toBe("string");
    expect(typeof content.endDate).toBe("string");
    // The participants are asked for this one event.
    expect(c.chronicle.listParticipants).toHaveBeenCalledWith("p1", ["e1"]);
  });

  it("hides Codex names and participant rows while keeping the event and causal titles", async () => {
    const world = detailWorld();
    const baseline = await makeCtx(world).executors.get_event_detail({
      eventId: "e1",
    });
    expect(baseline.content).toMatchObject({
      primaryCharacter: "Alice",
      location: "Place",
      participants: [{ codexId: "c3", name: "Bob", role: "witness" }],
    });

    const c = makeCtx(world);
    c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) => {
      c.log.push("listHiddenCodexIds");
      return new Set(ids);
    });
    const r = await c.executors.get_event_detail({ eventId: "e1" });
    const content = r.content as Record<string, unknown>;
    expect(content).toMatchObject({
      id: "e1",
      primaryCharacter: null,
      location: null,
      participants: [],
      relations: [
        { cause: "title-e1", effect: "effect" },
        { cause: "effect", effect: "title-e1" },
        { cause: "title-e1", effect: "hidden" },
      ],
    });
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", [
      "c1",
      "c2",
      "c3",
    ]);
  });

  it("loads scene links before Codex visibility, then reads the tree and view", async () => {
    const c = makeCtx(detailWorld());
    await c.executors.get_event_detail({ eventId: "e1" });
    expect(c.log).toEqual([
      "getTreeState",
      "getEvents",
      "getCodexNames",
      "listParticipants",
      "listRelations",
      "getCalendar",
      "getSceneEvents",
      "listHiddenCodexIds",
      "getTreeState", // the nodes, for the scene titles
      "getReadingOrder",
    ]);
  });
});

describe("get_character_timeline", () => {
  const timelineWorld: World = {
    events: [
      event("late", {
        ordinal: "a5",
        startTime: 720,
        kind: "generic",
        primaryCodexId: "c1",
      }),
      event("birth", {
        ordinal: "a1",
        startTime: 360,
        kind: "birth",
        primaryCodexId: "c1",
      }),
      event("with", { ordinal: "a3", startTime: 400, precision: "approx" }),
      event("other", { ordinal: "a2", primaryCodexId: "c2" }),
      event("hidden-birth", {
        ordinal: "a0",
        startTime: 0,
        kind: "birth",
        primaryCodexId: "c1",
        secret: true,
        revealSceneId: "s3",
      }),
    ],
    participants: [{ eventId: "with", codexEntryId: "c1", role: null }],
    names: { c1: "Alice" },
    activeSceneId: "s1",
  };

  it("answers codexId is required after the project check, with an empty events list", async () => {
    const c = makeCtx(timelineWorld);
    expect(await c.executors.get_character_timeline({ codexId: " " })).toEqual({
      name: "get_character_timeline",
      content: { events: [] },
      summary: "codexId is required",
      tokensUsed: 0,
    });
    expect(c.chronicle.getEvents).not.toHaveBeenCalled();
  });

  it("lists every involved event by date and uses the earliest birth, including a secret birth", async () => {
    const r = await makeCtx(timelineWorld).executors.get_character_timeline({
      codexId: "c1",
    });
    expect(r.summary).toBe("4 events for Alice");
    const content = r.content as {
      character: string;
      events: Array<Record<string, unknown>>;
    };
    expect(Object.keys(content)).toEqual([
      "character",
      "currentScene",
      "events",
    ]);
    expect(content.events[2]!.precision).toBe("approx");
    expect(content.events.map((e) => e.id)).toEqual([
      "hidden-birth",
      "birth",
      "with",
      "late",
    ]);
    expect(Object.keys(content.events[0]!)).toEqual([
      "id",
      "title",
      "kind",
      "ordinal",
      "startTime",
      "ageAtEvent",
      "precision",
      "position",
      "revealScene",
    ]);
    expect(content.events[0]!.revealScene).toEqual({
      id: "s3",
      title: "scene-s3",
      revealedToReader: false,
    });
    // base: the secret birth at 0, 360 days per year
    expect(content.events.map((e) => e.ageAtEvent)).toEqual([0, 1, 1, 2]);
  });

  it("returns the same not-found result for a hidden id and an absent id", async () => {
    const baseline = await makeCtx(
      timelineWorld,
    ).executors.get_character_timeline({
      codexId: "c1",
    });
    expect(baseline.content).toMatchObject({ character: "Alice" });

    for (const codexId of ["c1", "not-in-project"]) {
      const c = makeCtx(timelineWorld);
      c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) => {
        c.log.push("listHiddenCodexIds");
        return new Set(ids);
      });
      await expect(
        c.executors.get_character_timeline({ codexId }),
      ).resolves.toEqual({
        name: "get_character_timeline",
        content: null,
        summary: "Character not found",
        tokensUsed: 0,
      });
      expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", [
        codexId,
      ]);
      expect(c.chronicle.listHiddenCodexIds.mock.calls[0]).toHaveLength(2);
      expect(c.chronicle.getSceneEvents).not.toHaveBeenCalled();
    }
  });

  it("gives no age without a calendar", async () => {
    const r = await makeCtx({
      ...timelineWorld,
      calendar: null,
    }).executors.get_character_timeline({ codexId: "c1" });
    const content = r.content as {
      character: string;
      events: Array<{ ageAtEvent: unknown }>;
    };
    expect(content.character).toBe("Alice");
    expect(content.events.map((e) => e.ageAtEvent)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  const timelineOf = async (world: World) => {
    const r = await makeCtx({
      ...world,
      names: { c1: "Alice" },
    }).executors.get_character_timeline({ codexId: "c1" });
    return (
      r.content as {
        events: Array<{ id: string; ordinal: string; ageAtEvent: unknown }>;
      }
    ).events;
  };

  it("rounds the age down (1.6 years is 1), also before the birth (-0.4 years is -1, not -0)", async () => {
    // 360 days per year, the birth at 360
    const events = await timelineOf({
      events: [
        event("before", {
          ordinal: "a0",
          startTime: 216,
          primaryCodexId: "c1",
        }),
        event("birth", {
          ordinal: "a1",
          startTime: 360,
          kind: "birth",
          primaryCodexId: "c1",
        }),
        event("later", {
          ordinal: "a2",
          startTime: 936,
          primaryCodexId: "c1",
        }),
      ],
      activeSceneId: "s3",
    });
    expect(events.map((e) => [e.id, e.ageAtEvent])).toEqual([
      ["before", -1],
      ["birth", 0],
      ["later", 1],
    ]);
  });

  it("takes the smallest start time of every birth as the base, wherever it is in the list", async () => {
    const birth = (id: string, ordinal: string, startTime: number) =>
      event(id, {
        ordinal,
        startTime,
        kind: "birth",
        primaryCodexId: "c1",
      });
    const events = await timelineOf({
      events: [
        birth("b500", "a0", 500),
        birth("b100", "a1", 100),
        birth("b300", "a2", 300),
        event("later", { ordinal: "a3", startTime: 460, primaryCodexId: "c1" }),
      ],
      activeSceneId: "s3",
    });
    // base 100, 360 days per year
    expect(events.map((e) => [e.id, e.ageAtEvent])).toEqual([
      ["b100", 0],
      ["b300", 0],
      ["later", 1],
      ["b500", 1],
    ]);
  });

  it("breaks ties between undated events by the plain string order of the ordinal", async () => {
    const at = (ordinal: string) =>
      event(`e-${ordinal}`, { ordinal, primaryCodexId: "c1" });
    const events = await timelineOf({
      events: [at("a2"), at("a10"), at("Zz"), at("a0")],
      activeSceneId: "s3",
    });
    // ASCII: "Zz" < "a0" < "a10" < "a2"
    expect(events.map((e) => e.ordinal)).toEqual(["Zz", "a0", "a10", "a2"]);
  });

  it("checks only the requested Codex id before loading scene links", async () => {
    const c = makeCtx(timelineWorld);
    await c.executors.get_character_timeline({ codexId: "c1" });
    expect(c.log).toEqual([
      "getTreeState",
      "getEvents",
      "listParticipants",
      "getCalendar",
      "getCodexNames",
      "listHiddenCodexIds",
      "getSceneEvents",
      "getTreeState",
      "getReadingOrder",
    ]);
    expect(c.chronicle.listParticipants).toHaveBeenCalledWith("p1");
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", ["c1"]);
    expect(c.chronicle.getReadingOrder).toHaveBeenCalledTimes(1);
    expect(c.chronicle.getSceneEvents).toHaveBeenCalledTimes(1);
  });
});

describe("get_chronicle_state", () => {
  const stateWorld = (over: World = {}): World => ({
    events: [
      event("e1", {
        ordinal: "a0",
        startTime: 100,
        startGranularity: "day",
        primaryCodexId: "c1",
        title: "found",
      }),
      event("sec", {
        ordinal: "a1",
        startTime: 200,
        startGranularity: "day",
        primaryCodexId: "c1",
        title: "SECRET-TITLE",
        secret: true,
        revealSceneId: "s2",
      }),
    ],
    sceneEvents: [
      { sceneId: "s1", eventId: "e1" },
      { sceneId: "s2", eventId: "sec" },
    ],
    participants: [{ eventId: "e1", codexEntryId: "c1", role: null }],
    names: { c1: "Alice" },
    activeSceneId: "s3",
    ...over,
  });

  it("keeps only unstamped background events in both outputs when all events lack dates", async () => {
    const events = ["a", "b", "c", "d", "linked"].map((id) =>
      event(id, { primaryCodexId: "hero" }),
    );
    const sceneEvents = [{ sceneId: "s1", eventId: "linked" }];
    const relations = [{ causeId: "linked", effectId: "d" }];
    const args = {
      events,
      sceneEvents,
      relations,
      calendar: null,
      sceneId: "s1",
      participants: [],
      readingOrder: new Map([["s1", 0]]),
      codexNames: new Map([["hero", "Hero"]]),
      lang: "en",
    };
    expect(assembleChronicleSnapshotText(args)).toBe(
      "Story time: not determined\nOff-page background:\n- title-d (date uncertain)\n- title-c (date uncertain)\n- title-b (date uncertain)",
    );
    const result = await makeCtx({
      events,
      sceneEvents,
      relations,
      activeSceneId: "s1",
      calendar: null,
    }).executors.get_chronicle_state({});
    expect(result.content).toEqual({
      time: {
        source: "none",
        startTime: null,
        season: null,
        precision: null,
        formattedDate: null,
      },
      characters: [],
      recentEvents: [],
      unresolvedCausal: [],
      offpage: ["d", "c", "b"].map((id) => ({
        eventId: id,
        title: "title-" + id,
        note: null,
        relTime: null,
        precision: "unknown",
      })),
    });
  });

  it("answers No sceneId and no active scene when neither is given (the project is checked first)", async () => {
    const c = makeCtx(stateWorld({ activeSceneId: null }));
    expect(await c.executors.get_chronicle_state({})).toEqual({
      name: "get_chronicle_state",
      content: null,
      summary: "No sceneId and no active scene",
      tokensUsed: 0,
    });
    expect(c.chronicle.getEvents).not.toHaveBeenCalled();
    const blank = makeCtx(stateWorld({ activeSceneId: null }));
    expect(
      (await blank.executors.get_chronicle_state({ sceneId: "  " })).summary,
    ).toBe("No sceneId and no active scene");
  });

  it("answers No chronicle events before it loads anything else", async () => {
    const c = makeCtx(stateWorld({ events: [] }));
    expect(await c.executors.get_chronicle_state({})).toEqual({
      name: "get_chronicle_state",
      content: null,
      summary: "No chronicle events",
      tokensUsed: 0,
    });
    for (const fn of [
      c.chronicle.listParticipants,
      c.chronicle.getSceneEvents,
      c.chronicle.getCalendar,
      c.chronicle.listRelations,
      c.chronicle.getCodexNames,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("returns the calendar summary only when a calendar exists", async () => {
    const withCalendar = await makeCtx(
      stateWorld(),
    ).executors.get_chronicle_state({
      sceneId: "s3",
    });
    expect(withCalendar.content).toHaveProperty("calendar", {
      daysPerYear: CALENDAR.daysPerYear,
      startYear: CALENDAR.startYear,
      months: CALENDAR.months,
      leapRule: CALENDAR.leapRule,
      reform: CALENDAR.reform,
    });
    const withoutCalendar = await makeCtx(
      stateWorld({ calendar: null }),
    ).executors.get_chronicle_state({ sceneId: "s3" });
    expect(withoutCalendar.content).not.toHaveProperty("calendar");
  });

  it("reads the tree state for the active scene ONLY when no sceneId was given", async () => {
    const given = makeCtx(stateWorld());
    await given.executors.get_chronicle_state({ sceneId: "s3" });
    // the project, and the nodes after the events
    expect(given.getTreeState).toHaveBeenCalledTimes(2);
    const omitted = makeCtx(stateWorld());
    await omitted.executors.get_chronicle_state({});
    // the project, the active scene, and the nodes
    expect(omitted.getTreeState).toHaveBeenCalledTimes(3);
  });

  it("copies the anchor reading order and passes it the tree's nodes array", async () => {
    const iterableOnly = {
      [Symbol.iterator]: () =>
        new Map([
          ["s1", 0],
          ["s2", 1],
          ["s3", 2],
        ])[Symbol.iterator](),
    } as unknown as ReadonlyMap<string, number>;
    const c = makeCtx({
      events: [event("e1", { startTime: 10, startGranularity: "day" })],
      sceneEvents: [{ sceneId: "s2", eventId: "e1" }],
      readingOrder: iterableOnly,
    });
    const r = await c.executors.get_chronicle_state({ sceneId: "s3" });
    expect(r.summary).toBe("Chronicle state at scene (proxy)");
    expect(c.chronicle.getReadingOrder).toHaveBeenCalledWith(c.nodes);
    expect(c.chronicle.listHiddenCodexIds).not.toHaveBeenCalled();
  });

  it("uses the model's sceneId for the anchor, while Codex visibility takes only project and ids", async () => {
    // active = s3 (the reveal scene s2 is behind it), the model asks for s1.
    const askedCtx = makeCtx(stateWorld());
    const asked = await askedCtx.executors.get_chronicle_state({
      sceneId: "s1",
    });
    expect(JSON.stringify(asked.content)).not.toContain("SECRET-TITLE");
    const activeCtx = makeCtx(stateWorld());
    const active = await activeCtx.executors.get_chronicle_state({});
    expect(JSON.stringify(active.content)).toContain("SECRET-TITLE");
    expect(active.name).toBe("get_chronicle_state");
    for (const c of [askedCtx, activeCtx]) {
      expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", ["c1"]);
      expect(c.chronicle.listHiddenCodexIds.mock.calls[0]).toHaveLength(2);
    }
  });

  it("marks endpoints relative to the requested scene, not the active scene", async () => {
    const world = {
      events: [
        event("e1", {
          startTime: 10,
          startGranularity: "day",
          ordinal: "a0",
          revealSceneId: "s2",
        }),
      ],
      sceneEvents: [{ sceneId: "s1", eventId: "e1" }],
      activeSceneId: "s3",
    };
    const requested = await makeCtx(world).executors.get_chronicle_state({
      sceneId: "s1",
    });
    const content = requested.content as {
      recentEvents: Array<Record<string, unknown>>;
    };
    expect(content.recentEvents[0]).toMatchObject({
      revealScene: {
        id: "s2",
        title: "scene-s2",
        revealedToReader: false,
      },
    });
    const active = await makeCtx(world).executors.get_chronicle_state({});
    expect(
      (active.content as { recentEvents: Array<Record<string, unknown>> })
        .recentEvents[0]?.revealScene,
    ).toEqual({ id: "s2", title: "scene-s2", revealedToReader: true });
  });

  it("removes hidden people before selecting snapshot characters", async () => {
    const baseline = await makeCtx(stateWorld()).executors.get_chronicle_state({
      sceneId: "s3",
    });
    expect(
      (baseline.content as { characters: Array<Record<string, unknown>> })
        .characters,
    ).toContainEqual(expect.objectContaining({ codexId: "c1", name: "Alice" }));

    const c = makeCtx(stateWorld());
    c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) => {
      c.log.push("listHiddenCodexIds");
      return new Set(ids);
    });
    const r = await c.executors.get_chronicle_state({ sceneId: "s1" });
    const characters = (
      r.content as { characters: Array<Record<string, unknown>> }
    ).characters;
    expect(characters).toEqual([]);
    expect(JSON.stringify(characters)).not.toContain("Alice");
    expect(JSON.stringify(characters)).not.toContain("c1");
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", ["c1"]);
    expect(c.chronicle.listHiddenCodexIds.mock.calls[0]).toHaveLength(2);
  });

  it("does not restore an older location when the latest location Codex is hidden", async () => {
    const world: World = {
      events: [
        event("old-place", {
          ordinal: "a0",
          startTime: 100,
          startGranularity: "day",
          primaryCodexId: "c1",
          locationCodexId: "old-place-id",
        }),
        event("hidden-place", {
          ordinal: "a1",
          startTime: 200,
          startGranularity: "day",
          primaryCodexId: "c1",
          locationCodexId: "hidden-place-id",
        }),
      ],
      sceneEvents: [{ sceneId: "s3", eventId: "hidden-place" }],
      names: {
        c1: "Alice",
        "old-place-id": "Old Place",
        "hidden-place-id": "Hidden Place",
      },
    };
    const baseline = await makeCtx(world).executors.get_chronicle_state({
      sceneId: "s3",
    });
    expect(
      (baseline.content as { characters: Array<{ location: string | null }> })
        .characters[0]?.location,
    ).toBe("Hidden Place");

    const c = makeCtx(world);
    c.chronicle.listHiddenCodexIds.mockImplementation(async (_p, ids) => {
      c.log.push("listHiddenCodexIds");
      return new Set(ids.filter((id) => id === "hidden-place-id"));
    });
    const r = await c.executors.get_chronicle_state({ sceneId: "s3" });
    const characters = (
      r.content as {
        characters: Array<{
          codexId: string;
          name: string;
          location: string | null;
        }>;
      }
    ).characters;
    expect(characters).toEqual([
      {
        codexId: "c1",
        name: "Alice",
        status: "unknown",
        age: null,
        location: null,
      },
    ]);
    expect(c.chronicle.listHiddenCodexIds).toHaveBeenCalledWith("p1", [
      "c1",
      "hidden-place-id",
      "old-place-id",
    ]);
  });

  it("skips Codex visibility when the snapshot has no Codex candidates", async () => {
    const c = makeCtx({
      events: [event("e1")],
      sceneEvents: [{ sceneId: "s3", eventId: "e1" }],
    });
    await c.executors.get_chronicle_state({ sceneId: "s3" });
    expect(c.chronicle.listHiddenCodexIds).not.toHaveBeenCalled();
  });

  it("anchors on the scene's own date when it has one (the nodes carry the chronicle columns), and on the stamped events otherwise", async () => {
    const own = makeCtx(
      stateWorld({
        nodes: [
          scene("s1", "a0"),
          scene("s2", "a1"),
          scene("s3", "a2", {
            chronicleStartTime: 300,
            chronicleStartMinute: null,
            chronicleStartGranularity: "day",
            chroniclePrecision: "exact",
          }),
        ],
      }),
    );
    expect((await own.executors.get_chronicle_state({})).summary).toBe(
      "Chronicle state at scene (scene)",
    );
    const stamped = await makeCtx(stateWorld()).executors.get_chronicle_state({
      sceneId: "s1",
    });
    expect(stamped.summary).toBe("Chronicle state at scene (stamped)");
    // a node with no chronicle columns (the optional fields absent) is a node with no date
    const none = await makeCtx(
      stateWorld({ sceneEvents: [], participants: [] }),
    ).executors.get_chronicle_state({ sceneId: "s3" });
    expect(none.summary).toBe("Chronicle state at scene (none)");
  });

  it("takes the defaults of a scene node that lacks the chronicle columns: no granularity is no date, an absent precision is exact", async () => {
    // a start time with no granularity is not a date (the default granularity is "none")
    const undated = await makeCtx(
      stateWorld({
        sceneEvents: [],
        nodes: [
          scene("s1", "a0"),
          scene("s2", "a1"),
          scene("s3", "a2", { chronicleStartTime: 300 }),
        ],
      }),
    ).executors.get_chronicle_state({ sceneId: "s3" });
    expect(undated.summary).toBe("Chronicle state at scene (none)");
    // a dated scene with no precision column reads as "exact"
    const dated = await makeCtx(
      stateWorld({
        sceneEvents: [],
        nodes: [
          scene("s1", "a0"),
          scene("s2", "a1"),
          scene("s3", "a2", {
            chronicleStartTime: 300,
            chronicleStartGranularity: "day",
          }),
        ],
      }),
    ).executors.get_chronicle_state({ sceneId: "s3" });
    expect(dated.summary).toBe("Chronicle state at scene (scene)");
    expect(
      (dated.content as { time: { precision: unknown } }).time.precision,
    ).toBe("exact");
  });

  it("ignores a note and a folder as a source of the scene's own date", async () => {
    const r = await makeCtx(
      stateWorld({
        sceneEvents: [],
        nodes: [
          scene("s3", "a2", { nodeType: "note", chronicleStartTime: 5 }),
          scene("s1", "a0"),
        ],
        readingOrder: new Map([["s3", 0]]),
      }),
    ).executors.get_chronicle_state({ sceneId: "s3" });
    expect(r.summary).toBe("Chronicle state at scene (none)");
  });

  it("keeps the tree and reading-order reads for the anchor, then checks Codex visibility", async () => {
    const c = makeCtx(stateWorld());
    await c.executors.get_chronicle_state({ sceneId: "s3" });
    expect(c.log).toEqual([
      "getTreeState",
      "getEvents",
      "listParticipants",
      "getSceneEvents",
      "getCalendar",
      "listRelations",
      "getCodexNames",
      "getTreeState",
      "getReadingOrder",
      "listHiddenCodexIds",
    ]);
  });

  it("counts tokens from the structured snapshot", async () => {
    const r = await makeCtx(stateWorld()).executors.get_chronicle_state({});
    expect(r.tokensUsed).toBe(JSON.stringify(r.content).length);
  });
});

describe("Codex visibility port failures", () => {
  it("propagates a rejected visibility check from each chronicle read tool", async () => {
    const run = [
      (c: ReturnType<typeof makeCtx>) => c.executors.list_events({}),
      (c: ReturnType<typeof makeCtx>) =>
        c.executors.get_event_detail({ eventId: "e1" }),
      (c: ReturnType<typeof makeCtx>) =>
        c.executors.get_character_timeline({ codexId: "c1" }),
      (c: ReturnType<typeof makeCtx>) => c.executors.get_chronicle_state({}),
    ];
    for (const invoke of run) {
      const c = makeCtx({
        events: [event("e1", { primaryCodexId: "c1" })],
        names: { c1: "Alice" },
      });
      const failure = new Error("Codex visibility failed");
      c.chronicle.listHiddenCodexIds.mockRejectedValue(failure);
      await expect(invoke(c)).rejects.toBe(failure);
    }
  });
});
