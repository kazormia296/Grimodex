// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getProjectCalendar, listEvents } from "@/features/chronicle/api";
import { runAgentLoop } from "./agentLoop";
import type { AgentMessagePayload } from "./agentTypes";
import { executeReadOnlyTool, executeTool } from "./toolExecutors";
import { PROTECTED_TOOLS } from "./toolWriteAuthorization";

function event(id: string, startTime: number) {
  return {
    id,
    projectId: "p1",
    title: `出来事${startTime}`,
    version: 1,
    kind: id === "e2" ? "birth" : "generic",
    primaryCodexId: id === "e1" ? "c1" : null,
    locationCodexId: null,
    revealSceneId: null as string | null,
    ordinal: `a${startTime}`,
    startTime,
    endTime: null,
    startMinute: null,
    endMinute: null,
    startGranularity: "day",
    endGranularity: "none",
    precision: "exact",
  };
}

let rows: ReturnType<typeof event>[];
const row = (id: string) => rows.find((e) => e.id === id);
function replace(id: string, title: string) {
  const version = row(id)!.version + 1;
  rows = rows.map((e) => (e.id === id ? { ...e, title, version } : e));
  return { version };
}
function edit(id = "e1") {
  replace(id, "作者");
}
const writes = vi.fn((id: string, baseVersion: number, title?: string) => {
  const current = row(id)!;
  if (baseVersion !== current.version) {
    throw new Error(
      `event '${id}' version conflict: expected ${baseVersion}, found ${current.version}`,
    );
  }
  return replace(id, title ?? current.title);
});

vi.mock("@/features/agent-writes/event", () => ({
  agentCreateEvent: async (
    { title }: { title: string },
    _options: unknown,
    onCreatedVersion?: (version: number) => void,
  ) => {
    const created = { ...event("e3", 3), title };
    rows = [...rows, created];
    onCreatedVersion?.(created.version);
    return { id: created.id, title };
  },
  agentUpdateEvent: async (input: {
    eventId: string;
    baseVersion: number;
    title: string;
  }) => writes(input.eventId, input.baseVersion, input.title),
  agentSetEventParticipants: async (
    id: string,
    _ids: string[],
    options: { baseVersion: number },
  ) => writes(id, options.baseVersion),
  agentDeleteEvent: async (id: string, options: { baseVersion: number }) => {
    const result = writes(id, options.baseVersion);
    rows = rows.filter((e) => e.id !== id);
    return result;
  },
  agentLinkSceneEvent: vi.fn(),
  agentAddEventRelation: vi.fn(),
}));
vi.mock("../contextBuilder", () => ({
  ensureTokenizer: async () => {},
  countTokens: (text: string) => text.length,
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p1",
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      projectId: "p1",
      activeSceneId: "s1",
      nodes: [
        { id: "s1", title: "場面" },
        { id: "e2", title: "開示" },
      ],
    }),
  },
}));
vi.mock("@/features/codex/phaseResolver", () => ({
  computeGlobalSceneOrder: () =>
    new Map([
      ["s1", 0],
      ["e2", 1],
    ]),
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  listCodexIdsHiddenFromAi: async () => new Set(),
}));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [{ id: "c1", name: "人物", version: 1 }],
      }),
    }),
  },
}));
vi.mock("@/features/semantic-search/api", () => ({
  eventsSemanticSearch: async () => [
    { eventId: "e1", title: "索引", kind: "generic", score: 1 },
  ],
}));
vi.mock("@/features/chronicle/api", () => ({
  listEvents: vi.fn(async (projectId: string) =>
    rows.filter((e) => e.projectId === projectId),
  ),
  listSceneEventsForProject: async () => [{ sceneId: "s1", eventId: "e1" }],
  listEventParticipantsForProject: async () => [],
  listEventRelations: async () => [],
  getProjectCalendar: vi.fn(async () => null),
}));

beforeEach(() => {
  rows = [event("e1", 1), event("e2", 2)];
  vi.clearAllMocks();
});

const call = (name: string, input: Record<string, unknown> = {}) => ({
  name,
  input,
});
const list = call("list_events");
const detail = call("get_event_detail", { eventId: "e1" });
const state = call("get_chronicle_state");
const ask = call("ask_user");
const create = call("create_event", {
  title: "新規",
  startTime: 3,
  precision: "exact",
});
const update = (eventId = "e1") =>
  call("update_event", { eventId, title: "AI" });
const participants = (eventId = "e1") =>
  call("set_event_participants", { eventId, codexEntryIds: ["c1"] });
let serial = 0;

async function run(
  batches: readonly (readonly ReturnType<typeof call>[])[],
  options: {
    afterFirst?: () => void;
    onWait?: () => void | Promise<void>;
    readOnly?: boolean;
    tokenBudget?: number;
  } = {},
) {
  let turn = 0;
  let sent: AgentMessagePayload[] = [];
  const result = await runAgentLoop({
    messages: [],
    tools: [...new Set(batches.flat().map((t) => t.name))].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {}, required: [] },
    })),
    tokenBudget: options.tokenBudget ?? 10000,
    callLimitMessage: "calls",
    tokenBudgetMessage: "tokens",
    onProgress: vi.fn(),
    onTextChunk: vi.fn(),
    sendToLLM: async (messages) => {
      sent = [...messages];
      if (turn === 1) options.afterFirst?.();
      const batch = batches[turn++];
      if (!batch) return { blocks: [], stopReason: "end_turn" };
      const blocks = batch.map(({ name, input }) => ({
        type: "tool_use" as const,
        name,
        input: { ...input },
        id: `call-${++serial}`,
      }));
      return {
        blocks,
        stopReason: "tool_use",
        agentAuthorityCapabilities: Object.fromEntries(
          blocks
            .filter((b) => PROTECTED_TOOLS.has(b.name))
            .map(({ id }) => [
              id,
              {
                capability: `grant-${id}`,
                executionId: `exec-${id}`,
                chatMessageId: `message-${id}`,
                mainOwnedProvenanceId: `source-${id}`,
              },
            ]),
        ),
      };
    },
    executeTool: async (name, id, params, authorization) => {
      if (name === "ask_user" || name === "run_research") {
        await options.onWait?.();
        return {
          name,
          toolCallId: id,
          content: "回答",
          summary: "回答",
          tokensUsed: 2,
        };
      }
      return options.readOnly
        ? executeReadOnlyTool(name, id, params)
        : executeTool(name, id, params, authorization);
    },
  });
  expect(result.stoppedReason).toBe("completed");
  const replies = sent.filter((m) => m.role === "tool_result");
  expect(replies).toHaveLength(batches.flat().length);
  return replies.map((m) => m.content);
}

const bases = () => writes.mock.calls.map(([id, version]) => [id, version]);
const conflict = (id = "e1") =>
  `Error: event '${id}' version conflict: expected 1, found 2`;
function expectAuthor(reply: string, id = "e1") {
  expect.soft(bases()).toContainEqual([id, 1]);
  expect.soft(row(id)).toMatchObject({ title: "作者", version: 2 });
  expect.soft(reply).toBe(conflict(id));
}
function expectSuccess(replies: string[]) {
  for (const reply of replies) expect(reply).not.toMatch(/^Error:/);
}

describe("年表を渡した版での書込み", () => {
  it.each([
    ["質問の間に別のループが読む", [[list], [ask, update()]], false],
    [
      "一覧と同じ応答で質問する間に別のループが読む",
      [[list, ask, update()]],
      false,
    ],
    [
      "一覧と同じ応答で子のループが調べる",
      [[list, call("run_research"), update()]],
      true,
    ],
  ] as const)("%s", async (_, batches, readOnly) => {
    const replies = await run(batches, {
      onWait: async () => {
        edit();
        const [child] = await run([[detail]], { readOnly });
        expect(JSON.parse(child)).toMatchObject({ id: "e1", title: "作者" });
      },
    });
    expect(replies[0]).toContain('"id":"e1"');
    expectAuthor(replies[2]);
  });

  it("一覧の組み立て中に別のループが読んでも一覧に使った行の版を照合する", async () => {
    vi.mocked(getProjectCalendar).mockImplementationOnce(async () => {
      edit();
      await run([[detail]]);
      return null;
    });
    const [content, reply] = await run([[list], [update()]]);
    expect(content).toContain('"title":"出来事1"');
    expect(listEvents).toHaveBeenCalledTimes(3);
    expectAuthor(reply);
  });

  it("同じ応答の二つの更新で同じ版を照合する", async () => {
    const replies = await run([[list, ask, update(), update()]], {
      onWait: edit,
    });
    expect(replies[0]).toContain('"id":"e1"');
    expect(replies[2]).toBe(conflict());
    expect.soft(bases()).toEqual([
      ["e1", 1],
      ["e1", 1],
    ]);
    expectAuthor(replies[3]);
  });

  it("同じ応答で更新した出来事だけ次の版に進める", async () => {
    const replies = await run([[list, ask, update(), update("e2")]], {
      onWait: () => edit("e2"),
    });
    expect(replies[0]).toContain('"id":"e2"');
    expect(replies[2]).toBe('{"id":"e1"}');
    expect(row("e1")).toMatchObject({ title: "AI", version: 2 });
    expectAuthor(replies[3], "e2");
  });

  for (const read of [
    list,
    detail,
    call("get_character_timeline", { codexId: "c1" }),
    state,
  ]) {
    it.each([
      update(),
      call("delete_event", { eventId: "e1" }),
      participants(),
    ])(`${read.name} の次の応答で $name の版を照合する`, async (write) => {
      const [content, reply] = await run([[read], [write]], {
        afterFirst: () => edit(),
      });
      expect(JSON.parse(content)).toMatchObject(
        read === state
          ? { recentEvents: [{ eventId: "e1" }] }
          : read === detail
            ? { id: "e1" }
            : {
                events: expect.arrayContaining([
                  expect.objectContaining({ id: "e1" }),
                ]),
              },
      );
      expectAuthor(reply);
    });
  }

  it("状態の背景に出た出来事の版を照合する", async () => {
    rows = [event("e1", 2), event("e2", 1)];
    const [content, reply] = await run([[state], [update("e2")]], {
      afterFirst: () => edit("e2"),
    });
    expect(JSON.parse(content)).toMatchObject({ offpage: [{ eventId: "e2" }] });
    expectAuthor(reply, "e2");
  });

  it("詳細をもう一度渡した次の応答からその版を使う", async () => {
    const replies = await run([[detail], [detail, update()], [update()]], {
      afterFirst: () => edit(),
    });
    expect(JSON.parse(replies[0])).toMatchObject({
      id: "e1",
      title: "出来事1",
    });
    expect(JSON.parse(replies[1])).toMatchObject({ id: "e1", title: "作者" });
    expect.soft(bases()).toEqual([
      ["e1", 1],
      ["e1", 2],
    ]);
    expect.soft(replies[2]).toBe(conflict());
    expect(replies[3]).toBe('{"id":"e1"}');
    expect(row("e1")).toMatchObject({ title: "AI", version: 3 });
  });

  it("別の種別の一覧では対象の版を維持する", async () => {
    const replies = await run(
      [[list], [call("list_events", { kind: "birth" })], [update()]],
      { afterFirst: () => edit() },
    );
    expect(replies[0]).toContain('"id":"e1"');
    expect(JSON.parse(replies[1])).toMatchObject({ events: [{ id: "e2" }] });
    expectAuthor(replies[2]);
  });

  it("作成した出来事は作成時の版で照合する", async () => {
    const [created, reply] = await run([[create], [update("e3")]], {
      afterFirst: () => edit("e3"),
    });
    expect(JSON.parse(created)).toEqual({ id: "e3", title: "新規" });
    expectAuthor(reply, "e3");
  });

  it("同じ応答で二度読んだ出来事は小さい方の版を使う", async () => {
    const replies = await run([[list, ask, detail], [update()]], {
      onWait: async () => {
        edit();
        await run([[list]]);
      },
    });
    expect(replies[0]).toContain('"id":"e1"');
    expect(replies[2]).toContain('"title":"作者"');
    expectAuthor(replies[3]);
  });
});

it.each(["e1", "e2"])(
  "切り詰めた一覧の id の位置で %s の基準版を決める",
  async (id) => {
    const [content, reply] = await run([[list], [update(id)]], {
      tokenBudget: 960,
      afterFirst: () => edit(id),
    });
    expect(content).toContain("...[truncated:");
    expect(content).toContain('"id":"e1"');
    expect(content).not.toContain('"id":"e2"');
    if (id === "e1") expectAuthor(reply);
    else {
      expect(bases()).toEqual([[id, 2]]);
      expect(row(id)).toMatchObject({ title: "AI", version: 3 });
    }
  },
);

describe("年表の書込みと読みの範囲", () => {
  it.each([update(), participants()])(
    "$name の返した版でさらに更新できる",
    async (write) => {
      const replies = await run([[list], [write, update()]]);
      expectSuccess(replies);
      expect(bases()).toEqual([
        ["e1", 1],
        ["e1", 2],
      ]);
      expect(row("e1")?.version).toBe(3);
    },
  );

  it("同じ応答の読みと更新の後は更新の版を使う", async () => {
    expectSuccess(await run([[list, detail, update()], [update()]]));
    expect(listEvents).toHaveBeenCalledTimes(2);
    expect(bases()).toEqual([
      ["e1", 1],
      ["e1", 2],
    ]);
  });

  it.each([update("e3"), participants("e3")])(
    "作成した次の応答で $name ができる",
    async (write) => {
      expectSuccess(await run([[create], [write]]));
      expect(bases()).toEqual([["e3", 1]]);
    },
  );

  it("場面と因果を結んだ後も同じ版で更新できる", async () => {
    expectSuccess(
      await run([
        [list],
        [
          call("stamp_scene_event", { sceneId: "s1", eventId: "e1" }),
          call("add_event_relation", {
            causeEventId: "e1",
            effectEventId: "e2",
          }),
          update(),
        ],
      ]),
    );
    expect(bases()).toEqual([["e1", 1]]);
  });

  it("競合後に詳細を渡した次の応答で更新できる", async () => {
    const replies = await run([[list, ask, update()], [detail], [update()]], {
      onWait: edit,
    });
    expect(replies[2]).toBe(conflict());
    expect(replies[3]).toContain('"title":"作者"');
    expect(replies[4]).toBe('{"id":"e1"}');
    expect(bases()).toEqual([
      ["e1", 1],
      ["e1", 2],
    ]);
  });

  it("まだ読んでいない出来事は対象の行の版で更新できる", async () => {
    edit();
    expectSuccess(await run([[update()]]));
    expect(bases()).toEqual([["e1", 2]]);
  });

  it("検索だけで知った出来事は対象の行の版で更新できる", async () => {
    const replies = await run(
      [[call("search_events", { query: "索引" })], [update()]],
      { afterFirst: () => edit() },
    );
    expect(JSON.parse(replies[0])).toMatchObject([
      { eventId: "e1", title: "索引" },
    ]);
    expectSuccess(replies);
    expect(bases()).toEqual([["e1", 2]]);
  });

  it("別のループは独自の版で更新できる", async () => {
    const replies = await run([[list], [ask]], {
      onWait: async () => {
        edit();
        expectSuccess(await run([[update()]]));
      },
    });
    expect(replies[0]).toContain('"id":"e1"');
    expect(bases()).toEqual([["e1", 2]]);
  });

  it("別のプロジェクトの出来事は見つからない", async () => {
    rows = [{ ...event("e1", 1), projectId: "p2" }];
    expect(await run([[update()]])).toEqual(["Error: Event not found"]);
    expect(writes).not.toHaveBeenCalled();
  });

  it("開示の場面の id は出来事の版に数えない", async () => {
    rows = [{ ...event("e1", 1), revealSceneId: "e2" }, event("e2", 2)];
    const replies = await run([[detail], [update("e2")]], {
      afterFirst: () => edit("e2"),
    });
    expect(JSON.parse(replies[0])).toMatchObject({
      id: "e1",
      revealScene: { id: "e2" },
    });
    expectSuccess(replies);
    expect(bases()).toEqual([["e2", 2]]);
  });
});
