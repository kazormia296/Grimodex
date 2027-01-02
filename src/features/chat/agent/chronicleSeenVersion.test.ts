// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createChatTurnToolContext,
  createGuardedExecuteTool,
  withUiOperationLimit,
} from "@/application/chat/chatAgentToolHandlers";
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
    note: "元のメモ",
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
function replace(id: string, patch: { title?: string; note?: string } = {}) {
  const version = row(id)!.version + 1;
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  );
  rows = rows.map((e) => (e.id === id ? { ...e, ...changed, version } : e));
  return { version };
}
function edit(id = "e1") {
  replace(id, { title: "作者", note: "作者のメモ" });
}
const writes = vi.fn((id: string, baseVersion: number, patch = {}) => {
  const current = row(id)!;
  if (baseVersion !== current.version) {
    throw new Error(
      `event '${id}' version conflict: expected ${baseVersion}, found ${current.version}`,
    );
  }
  return replace(id, patch);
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
    title?: string;
    note?: string;
  }) =>
    writes(input.eventId, input.baseVersion, {
      title: input.title,
      note: input.note,
    }),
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
vi.mock("./codexEntryReadContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codexEntryReadContext")>()),
  canResolveCodexEntry: async (
    _projectId: string,
    _sceneId: string | null | undefined,
    id: string,
  ) => id !== "hidden" && id !== "missing",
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
const noteUpdate = (eventId = "e1") =>
  call("update_event", { eventId, note: "AIのメモ" });
const remove = (eventId = "e1") => call("delete_event", { eventId });
const detailWrites = () => [noteUpdate(), participants(), remove()];
let serial = 0;

async function run(
  batches: readonly (readonly ReturnType<typeof call>[])[],
  options: {
    afterFirst?: () => void;
    onWait?: () => void | Promise<void>;
    readOnly?: boolean;
    tokenBudget?: number;
    /** 指定すると、道具の実行をこの関数に通す。 */
    through?: typeof executeTool;
    chatMessageId?: string;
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
                chatMessageId: options.chatMessageId ?? `message-${id}`,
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
        : (options.through ?? executeTool)(name, id, params, authorization);
    },
  });
  expect(result.stoppedReason).toBe("completed");
  const replies = sent.filter((m) => m.role === "tool_result");
  expect(replies).toHaveLength(batches.flat().length);
  return replies.map((m) => m.content);
}

const bases = () => writes.mock.calls.map(([id, version]) => [id, version]);
const readFirst = (id = "e1") =>
  `Error: Read event '${id}' with get_event_detail before changing its note or participants, or deleting it.`;
function expectAuthorRow(id = "e1") {
  expect
    .soft(row(id))
    .toMatchObject({ title: "作者", note: "作者のメモ", version: 2 });
}
function expectAuthor(reply: string, id = "e1") {
  expect.soft(bases()).toContainEqual([id, 1]);
  expectAuthorRow(id);
  expect.soft(reply).toBe(readFirst(id));
}
const cannotReadInFull = (id = "e1") =>
  `Error: Event '${id}' is too long to read in full in this turn: its note and participants cannot be changed and it cannot be deleted here. The author can change participants or delete it in the app; a model with a larger context window can read it in full. Its title, kind and start date can still be changed (if that fails, read list_events again, filtered by this event's kind).`;
/** 詳細の参加者の欄の終わりが、ちょうど収まるトークン予算からの差で決める。 */
async function detailBudget(offset: number) {
  const [whole] = await run([[detail]]);
  const marker = '"participants":[]';
  return {
    whole,
    end: whole.indexOf(marker) + marker.length,
    tokenBudget: (whole.indexOf(marker) + marker.length + offset) * 4,
  };
}
/** 書込み先を呼ばずに、詳細の読みを案内する。 */
function expectReadFirst(reply: string, id = "e1") {
  expect.soft(writes).not.toHaveBeenCalled();
  expect.soft(reply).toBe(readFirst(id));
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
    expect(replies[2]).toBe(readFirst());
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
    it.each([update(), remove(), participants()])(
      `${read.name} の次の応答で $name の版を照合する`,
      async (write) => {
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
        if (read === detail || write.name === "update_event") {
          expectAuthor(reply);
        } else {
          expectAuthorRow();
          expectReadFirst(reply);
        }
      },
    );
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
    expect.soft(replies[2]).toBe(readFirst());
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
  it.each([
    [list, update()],
    [detail, participants()],
  ])(
    "$0.name の後の $1.name が返した版でさらに更新できる",
    async (read, write) => {
      const replies = await run([[read], [write, update()]]);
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

  it.each([update("e3"), participants("e3"), noteUpdate("e3"), remove("e3")])(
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
    expect(replies[2]).toBe(readFirst());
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

  it.each([update(), ...detailWrites()])(
    "別のプロジェクトの出来事への $name は見つからない",
    async (write) => {
      rows = [{ ...event("e1", 1), projectId: "p2" }];
      expect(await run([[write]])).toEqual(["Error: Event not found"]);
      expect(writes).not.toHaveBeenCalled();
    },
  );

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

describe("詳細を渡した出来事への書込み", () => {
  it.each(detailWrites())(
    "一覧の後に作者が直した出来事への $name は書かず、詳細の読みを案内する",
    async (write) => {
      const replies = await run([[list], [write]], {
        afterFirst: () => edit(),
      });
      expectAuthorRow();
      expectReadFirst(replies[1]);
    },
  );

  it.each(detailWrites())(
    "詳細の後に作者が直した出来事への $name は、一覧を読んでも書かれない",
    async (write) => {
      const replies = await run([[detail], [list], [write]], {
        afterFirst: () => edit(),
      });
      expectAuthor(replies[2]);
      expect.soft(bases()).toEqual([["e1", 1]]);
    },
  );

  it.each(detailWrites())(
    "一度も読んでいない出来事への $name は書かず、詳細の読みを案内する",
    async (write) => {
      const [reply] = await run([[write]]);
      expect.soft(row("e1")).toMatchObject({ note: "元のメモ", version: 1 });
      expectReadFirst(reply);
    },
  );

  it.each(detailWrites())(
    "一覧だけの出来事は、詳細を渡した次の応答で $name ができる",
    async (write) => {
      const replies = await run([[list], [write], [detail], [write]]);
      expect(replies[1]).toBe(readFirst());
      expectSuccess(replies.slice(2));
      expect(bases()).toEqual([["e1", 1]]);
    },
  );

  it.each(detailWrites())(
    "版が合わなかった $name は、詳細を渡した次の応答で通る",
    async (write) => {
      const replies = await run([[detail], [write], [detail], [write]], {
        afterFirst: () => edit(),
      });
      expect(replies[1]).toBe(readFirst());
      expectSuccess(replies.slice(2));
      expect(bases()).toEqual([
        ["e1", 1],
        ["e1", 2],
      ]);
    },
  );

  it.each([
    ["title", "AI"],
    ["startTime", 4],
  ])(
    "版が合わなかった後は、一覧を読み直せば %s を更新できる",
    async (field, value) => {
      const write = call("update_event", { eventId: "e1", [field]: value });
      const replies = await run([[list], [write], [list], [write]], {
        afterFirst: () => edit(),
      });
      expect(replies[1]).toBe(readFirst());
      expect(replies[3]).toBe('{"id":"e1"}');
      expect(bases()).toEqual([
        ["e1", 1],
        ["e1", 2],
      ]);
    },
  );

  it.each(detailWrites())(
    "一覧を読み直して版が進んでも、一覧だけの出来事への $name は書かない",
    async (write) => {
      const replies = await run([[list], [update()], [list], [write]], {
        afterFirst: () => edit(),
      });
      expect(replies[3]).toBe(readFirst());
      expect(bases()).toEqual([["e1", 1]]);
      expectAuthorRow();
    },
  );

  it.each(detailWrites())(
    "詳細の後の一覧で題を更新しても、読んでいない内容への $name は書かれない",
    async (write) => {
      const replies = await run([[detail], [list], [update()], [write]], {
        afterFirst: () => edit(),
      });
      expect(replies[2]).toBe('{"id":"e1"}');
      expect(replies[3]).toBe(readFirst());
      expect(bases().at(-1)).toEqual(["e1", 1]);
      expect(row("e1")).toMatchObject({ note: "作者のメモ", version: 3 });
    },
  );

  it.each([call("get_character_timeline", { codexId: "c1" }), state])(
    "$name の読み直しでは版を進めない",
    async (read) => {
      const replies = await run([[list], [read], [update()]], {
        afterFirst: () => edit(),
      });
      expect(replies[2]).toBe(readFirst());
      expect(bases()).toEqual([["e1", 1]]);
    },
  );

  it.each([
    ["行の終わりまで", 0, true],
    ["行の途中まで", -1, false],
  ])("読み直した一覧が%s渡った場合の版", async (_, offset, advances) => {
    const [whole] = await run([[list]]);
    const end = whole.indexOf("}", whole.indexOf('{"id":"e1"')) + 1;
    const replies = await run([[list], [list], [update()]], {
      tokenBudget: (end + offset) * 4,
      afterFirst: () => replace("e1", { title: "作者の題" }),
    });
    expect(replies[1]).toContain("...[truncated:");
    expect(bases()).toEqual([["e1", advances ? 2 : 1]]);
  });

  it.each([
    ["note", "AIのメモ"],
    ["locationCodexId", "c1"],
    ["endTime", 4],
    ["endMinute", 5],
    ["endGranularity", "day"],
    ["revealSceneId", "s1"],
  ])("一覧だけの出来事の %s の変更は書かない", async (field, value) => {
    const replies = await run([
      [list],
      [call("update_event", { eventId: "e1", title: "AI", [field]: value })],
    ]);
    expectReadFirst(replies[1]);
  });

  it.each([
    ["title", "AI"],
    ["kind", "birth"],
    ["primaryCodexId", "c1"],
    ["startTime", 4],
    ["startMinute", 5],
    ["startGranularity", "day"],
    ["precision", "approx"],
  ])("一覧が返す %s は一覧の版で変えられる", async (field, value) => {
    const replies = await run([
      [list],
      [call("update_event", { eventId: "e1", [field]: value })],
    ]);
    expectSuccess(replies);
    expect(bases()).toEqual([["e1", 1]]);
  });

  it("詳細を渡した出来事は、終了・場所・公開場面もまとめて変えられる", async () => {
    const write = call("update_event", {
      eventId: "e1",
      note: "AIのメモ",
      locationCodexId: "c1",
      endTime: 4,
      endMinute: 5,
      endGranularity: "day",
      revealSceneId: "s1",
    });
    expectSuccess(await run([[detail], [write]]));
    expect(bases()).toEqual([["e1", 1]]);
  });

  it.each([
    ["一覧", [[list], [update()], [noteUpdate()]]],
    ["読みなし", [[update()], [noteUpdate()]]],
  ])("題名の更新（%s）は詳細を渡したことにしない", async (_, batches) => {
    const replies = await run(batches);
    expect(replies.at(-1)).toBe(readFirst());
    expect(bases()).toEqual([["e1", 1]]);
  });

  it.each([
    ["題名の更新の後", [[detail], [update()], [noteUpdate()]]],
    ["同じ応答の題名の更新の後", [[detail, update()], [noteUpdate()]]],
    ["参加者の置換の後", [[detail], [participants(), noteUpdate()]]],
    ["一覧を重ねた後", [[detail], [list], [noteUpdate()]]],
    ["同じ応答で一覧と詳細", [[list, detail], [noteUpdate()]]],
    ["同じ応答で詳細と一覧", [[detail, list], [noteUpdate()]]],
  ])("詳細を渡した扱いを保つ：%s", async (_, batches) => {
    expectSuccess(await run(batches));
    expect(row("e1")).toMatchObject({ note: "AIのメモ" });
  });

  it("詳細と同じ応答の note の更新は、詳細が渡った次の応答から書く", async () => {
    const replies = await run([[detail, noteUpdate()], [noteUpdate()]]);
    expect(replies[1]).toBe(readFirst());
    expect(replies[2]).toBe('{"id":"e1"}');
    expect(bases()).toEqual([["e1", 1]]);
  });

  it.each([
    ["参加者の終わりまで", 0, true],
    ["参加者の終わりの手前まで", -1, false],
  ])("切り詰めた詳細が%s渡った場合の扱い", async (_, offset, full) => {
    rows = [{ ...event("e1", 1), note: "長".repeat(2000) }];
    const { whole, end, tokenBudget } = await detailBudget(offset);
    expect(end).toBeGreaterThan(2000);
    const [content, reply] = await run([[detail], [remove()]], { tokenBudget });
    expect(content.startsWith(whole.slice(0, end + offset) + "...")).toBe(true);
    if (full) {
      expect(reply).toBe('{"id":"e1"}');
      expect(bases()).toEqual([["e1", 1]]);
    } else {
      expect(writes).not.toHaveBeenCalled();
      expect(reply).toBe(cannotReadInFull());
    }
  });
});

describe("詳細を全部は渡せない出来事", () => {
  beforeEach(() => {
    rows = [{ ...event("e1", 1), note: "長".repeat(2000) }];
  });

  it.each(detailWrites())(
    "$name は書かず、この回では変えられないと返す",
    async (write) => {
      const { tokenBudget } = await detailBudget(-1);
      const replies = await run([[detail, write], [write]], { tokenBudget });
      expect(writes).not.toHaveBeenCalled();
      expect(replies.slice(1)).toEqual([
        cannotReadInFull(),
        cannotReadInFull(),
      ]);
    },
  );

  it("一覧が返す欄は更新できる", async () => {
    const { tokenBudget } = await detailBudget(-1);
    const replies = await run([[detail], [update()]], { tokenBudget });
    expect(replies[1]).toBe('{"id":"e1"}');
    expect(bases()).toEqual([["e1", 1]]);
  });

  it("版が合わなかった一覧の欄は、一覧を読み直して更新できる", async () => {
    const { tokenBudget } = await detailBudget(-1);
    const replies = await run([[detail], [update()], [list], [update()]], {
      tokenBudget,
      afterFirst: () => replace("e1", { title: "作者" }),
    });
    expect(replies[1]).toBe(cannotReadInFull());
    expect(replies[3]).toBe('{"id":"e1"}');
    expect(bases()).toEqual([
      ["e1", 1],
      ["e1", 2],
    ]);
  });

  it("後から全部を渡せたら、note を更新できる", async () => {
    const { tokenBudget } = await detailBudget(-1);
    const replies = await run([[detail], [detail], [noteUpdate()]], {
      tokenBudget,
      afterFirst: () => replace("e1", { note: "短いメモ" }),
    });
    expect(replies[2]).toBe('{"id":"e1"}');
    expect(bases()).toEqual([["e1", 2]]);
  });

  it("後から全部を渡せたら、版が合わない時は詳細の読みを案内する", async () => {
    const { tokenBudget } = await detailBudget(-1);
    const replies = await run([[detail], [detail], [ask, noteUpdate()]], {
      tokenBudget,
      afterFirst: () => replace("e1", { note: "短いメモ" }),
      onWait: () => edit(),
    });
    expect(replies[3]).toBe(readFirst());
  });

  it.each(detailWrites())(
    "全部を渡した後に長くなった出来事への $name は、この回では変えられないと返す",
    async (write) => {
      rows = [event("e1", 1)];
      const replies = await run([[detail], [detail], [write]], {
        tokenBudget: 4000,
        afterFirst: () => replace("e1", { note: "長".repeat(2000) }),
      });
      expect(replies[1]).toContain("...[truncated:");
      expect(replies[2]).toBe(cannotReadInFull());
      expect(bases()).toEqual([["e1", 1]]);
      expect(row("e1")?.version).toBe(2);
    },
  );
});

describe("同じ応答の書込みは、この応答より前に渡した版だけを根拠にする", () => {
  it.each([
    ["読みが初めての出来事", [], undefined, [1, 2]],
    ["一覧の後", [[list]], undefined, [1, 2]],
    [
      "詳細の後に作者が note を直し、一覧の後",
      [[detail], [list]],
      () => replace("e1", { note: "作者のメモ" }),
      [2, 1, 3],
    ],
  ] as const)(
    "%s：同じ応答の詳細と題名の更新の後は、詳細が渡った次の応答から書く",
    async (_, before, afterFirst, versions) => {
      for (const write of detailWrites()) {
        rows = [event("e1", 1), event("e2", 2)];
        writes.mockClear();
        const replies = await run(
          [...before, [detail, update(), write], [write]],
          { afterFirst },
        );
        expect.soft(replies.at(-2), write.name).toBe(readFirst());
        expect.soft(replies.at(-1), write.name).not.toMatch(/^Error:/);
        expect
          .soft(bases(), write.name)
          .toEqual(versions.map((version) => ["e1", version]));
      }
    },
  );

  it.each(detailWrites())(
    "前の応答で渡した版が基準版なら、同じ応答の更新の後の $name も通る",
    async (write) => {
      expectSuccess(await run([[detail], [update(), write]]));
      expect(bases()).toEqual([
        ["e1", 1],
        ["e1", 2],
      ]);
    },
  );

  it("同じ応答の一覧と題名の更新の後は、一覧の欄の版も更新の版になる", async () => {
    expectSuccess(await run([[list], [list, update()], [update()]]));
    expect(bases()).toEqual([
      ["e1", 1],
      ["e1", 2],
    ]);
  });

  it("読みのない題名の更新の版を、次の応答の照合に使う", async () => {
    const replies = await run([[update()], [update()]], {
      afterFirst: () => edit(),
    });
    expect(replies[1]).toBe(readFirst());
    expect(bases()).toEqual([
      ["e1", 1],
      ["e1", 2],
    ]);
  });
});

it("製品の実行の経路でも、一覧で渡した版を照合する", async () => {
  const turn = createChatTurnToolContext({
    executeTool,
    executeReadOnlyTool,
    enabled: true,
    projectId: "p1",
    workspacePath: null,
    sceneOrigin: { activeSceneId: "s1", effectiveSceneId: "s1" },
    tokenBudget: 10000,
    assertTurnAuthority: () => {},
  });
  const through = withUiOperationLimit(
    createGuardedExecuteTool({
      executeTool: turn.executeTool,
      assertTurnAuthority: () => {},
      handleAskUserTool: () => null,
      runResearchSubagent: () => null,
      beforeExecute: async () => null,
      fullyInjectedIds: new Set(),
      chatMessageId: "reply",
    }),
  );
  const replies = await run([[list], [update()]], {
    afterFirst: () => edit(),
    through,
    chatMessageId: "reply",
  });
  expectAuthor(replies[1]);
});

it("削除した出来事は表から外し、同じ id の行には詳細の読みを求める", async () => {
  const saved = event("e1", 1);
  const replies = await run([[detail], [remove()], [ask, noteUpdate()]], {
    onWait: () => {
      rows = [...rows, saved];
    },
  });
  expect(replies[3]).toBe(readFirst());
  expect(bases()).toEqual([["e1", 1]]);
});

it("切れる詳細の出来事は、kind で絞った一覧の後に題名を更新できる", async () => {
  rows = [
    ...Array.from({ length: 40 }, (_, i) => event(`x${i}`, i + 1)),
    { ...event("e1", 99), kind: "death", note: "長".repeat(9000) },
  ];
  const [all] = await run([[list]], { tokenBudget: 16000 });
  expect(all).not.toContain('"id":"e1"');
  const replies = await run(
    [
      [detail],
      [update()],
      [call("list_events", { kind: "death" })],
      [update()],
    ],
    { tokenBudget: 16000, afterFirst: () => replace("e1", { title: "作者" }) },
  );
  expect(replies[1]).toBe(cannotReadInFull());
  expect(replies[3]).toBe('{"id":"e1"}');
});
