import { EventEmitter } from "node:events";
import { createAgentToolLoop } from "../shared/agentEventReads.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  M4_READ_TOOL_NAMES,
  createM4ReadToolDefinitions,
} from "../shared/agentReadToolDefinitions.js";
import type { AiAuditEventInput } from "../shared/aiAuditEvents.js";
import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { MastraAgentTurnStartRequest } from "../shared/mastraAgentTurnWire.js";
import { CoreProjectRequiredError } from "../shared/mastraRead/ports.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import {
  createMastraAgentTools,
  type MastraAgentToolBinding,
} from "./mastra/agentToolAdapter.js";
import { createMainReadDb } from "./mastraRead/db.js";
import { MainReadError } from "./mastraRead/errors.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";
import { createTurnReadBindings } from "./mastraTurnReadBindings.js";

const failed =
  "read_failed: The read did not complete. Retry at most once; if it fails again, tell the user.";
const timeout =
  "read_timeout: The read did not answer in time. Retry at most once; if it fails again, tell the user.";
const invalid =
  "read_invalid: The read returned an unexpected result. Retry at most once; if it fails again, tell the user.";
const markers = ["MARK_ID_7731", "MARK_NAME_7731"];
const text = markers.join(" ");
const identity = {
  senderId: 1,
  workspaceId: "/workspace",
  sessionId: "session",
  callerId: "caller",
  callerEpoch: 1,
  profileId: "profile",
};
const params = {
  id: "id",
  eventId: "event",
  codexId: "entry",
  sceneId: "scene",
  threadId: "thread",
  query: "test",
  type: "character",
  tags: ["tag"],
};
const request = {
  turnId: "00000000-0000-4000-8000-00000000000a",
  chatSessionId: "chat",
  writerSessionId: "writer",
  projectId: "project",
  projectLoaded: true,
  currentSceneId: null,
  chatMessageId: "message",
  userMessageId: "user",
  route: {
    provider: "anthropic",
    model: "claude-x",
    endpointId: null,
    apiVariant: null,
    expectedOllamaEndpoint: null,
    thinking: null,
    effort: null,
    reasoningEnabled: null,
    reasoningEffort: null,
    webSearch: null,
  },
  messages: [
    { role: "system", content: "You write." },
    { role: "user", content: "Continue." },
  ],
  loop: {
    tokenBudget: 8000,
    maxToolCalls: 10,
    maxUserQuestions: 8,
    contextWindow: 32000,
    requestMaxOutputTokens: 4096,
    language: "ja",
    controlMessages: {
      callLimitMessage: "calls",
      tokenBudgetMessage: "tokens",
      userQuestionLimitMessage: "questions",
    },
    fallbackSystem: "You write.",
  },
  systemCacheSegments: null,
  systemVolatileTail: null,
  fullyInjectedIds: [],
  tools: M4_READ_TOOL_NAMES,
} satisfies MastraAgentTurnStartRequest;
const answer = (rows: unknown[] = []) =>
  JSON.stringify({ __grimodexDbResultKind: "read", rows });
afterEach(() => {
  vi.useRealTimers();
});

async function bindingFor(name: (typeof M4_READ_TOOL_NAMES)[number]) {
  const reject = vi
    .fn<() => Promise<string>>()
    .mockRejectedValue(new Error(text));
  const dbExecute = vi
    .fn<NapiBackendLike["dbExecute"]>()
    .mockResolvedValueOnce(answer())
    .mockResolvedValueOnce(answer())
    .mockImplementation(reject);
  const backend = {
    dbExecute,
    ftsSearch: reject,
    eventsSemanticSearch: reject,
    codexSemanticSearch: reject,
    foreshadowListOpenForContext: reject,
    foreshadowListWithLabels: reject,
  } as unknown as NapiBackendLike;
  const { bindings } = await createTurnReadBindings({
    backend,
    identity,
    hooks: {},
    request: { ...request, tools: [name] },
    projectId: request.projectId,
    currentSceneId: null,
    tokenizer: createPerCodePointTokenizer(),
    toolDefinitions: createM4ReadToolDefinitions(),
    resultTokenCap: 2000,
    eventReads: createAgentToolLoop(),
  });
  expect(dbExecute).toHaveBeenCalledTimes(2);
  // 各道具本体の失敗を調べる試験では、その手前の木と作品モードの再読を通す。
  const refresh = vi.fn(async () => answer());
  dbExecute.mockImplementationOnce(refresh).mockImplementationOnce(refresh);
  return { binding: bindings[0]!, dbExecute, reject, refresh };
}

async function check(
  binding: MastraAgentToolBinding,
  message: string,
  kind: string | null,
  original?: Error,
) {
  const name = binding.name;
  const onToolResult = vi.fn();
  const logReadFailure = vi.fn();
  const tools = createMastraAgentTools({
    names: [name],
    bindings: [binding],
    signal: new AbortController().signal,
    tokenBudget: 8000,
    countTokens: (s) => s.length,
    onToolResult,
    logReadFailure,
  });
  const error = await Promise.resolve(
    tools[name]!.execute!(params, { agent: { toolCallId: "call" } } as never),
  ).then(
    () => null,
    (e: Error) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).toBe(message);
  if (original) expect(error!.cause).toBe(original);
  else expect(error).not.toHaveProperty("cause");
  expect(onToolResult.mock.calls).toEqual([
    [{ toolName: name, toolCallId: "call", tokens: 0, summary: message }],
  ]);
  expect(logReadFailure.mock.calls).toEqual(
    kind ? [[`${message.split(":")[0]} tool=${name} kind=${kind}`]] : [],
  );
  for (const marker of markers)
    expect(
      JSON.stringify([
        error!.message,
        onToolResult.mock.calls,
        logReadFailure.mock.calls,
      ]),
    ).not.toContain(marker);
}

it.each(M4_READ_TOOL_NAMES)(
  "%s の読みの失敗を binding から固定の返答にする",
  async (name) => {
    const { binding, reject } = await bindingFor(name);
    await check(binding, failed, "Error");
    expect(reject).toHaveBeenCalled();
  },
);

it("作品モードの再読に失敗したら開始時の写しで検索せず、読みの失敗を返す", async () => {
  const { binding, dbExecute, reject, refresh } =
    await bindingFor("search_scenes");
  refresh
    .mockResolvedValueOnce(answer())
    .mockRejectedValueOnce(new Error(text));
  await check(binding, failed, "Error");
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(dbExecute.mock.calls.at(-1)?.[0]).toContain("phase_resolution_mode");
  expect(reject).not.toHaveBeenCalled();
});

it("get_scene の DB の時間切れを Drizzle 経由で分類する", async () => {
  vi.useFakeTimers();
  const { binding, dbExecute } = await bindingFor("get_scene");
  dbExecute.mockImplementationOnce(() => new Promise(() => {}));
  await Promise.all([
    check(binding, timeout, "Error"),
    vi.advanceTimersByTimeAsync(MAIN_READ_CALLER_TIMEOUT_MS.db_execute),
  ]);
  expect(dbExecute).toHaveBeenCalledTimes(5);
});

it.each([
  ["result-shape", "not JSON"],
  [
    "result-marker",
    JSON.stringify({ __grimodexDbResultKind: "other", rows: [] }),
  ],
  [
    "result-key",
    JSON.stringify({ __grimodexDbResultKind: "read", rows: [], extra: 1 }),
  ],
])("get_scene の DB の %s を Drizzle 経由で分類する", async (_, raw) => {
  const { binding, dbExecute } = await bindingFor("get_scene");
  dbExecute.mockResolvedValueOnce(raw);
  await check(binding, invalid, "Error");
  expect(dbExecute).toHaveBeenCalledTimes(5);
});

function throwing(error: unknown) {
  return {
    name: "get_scene",
    description: "read",
    readOnly: true,
    execute: async () => {
      throw error;
    },
  };
}
it.each([
  null,
  text,
  Object.create(null),
  new MainReadError("argument", text),
  new MainReadError("scope", text),
  new Error(text),
  new CoreProjectRequiredError(),
])("読みの例外を固定文にする（%#）", async (error) => {
  await check(
    throwing(error),
    failed,
    error instanceof Error ? "Error" : "unknown",
  );
});
it("別の bundle の案内の印を受け付ける", async () => {
  const error = Object.assign(new Error("guidance"), {
    [Symbol.for("grimodex.agentToolGuidance")]: true,
  });
  await check(throwing(error), "guidance", null);
});
it("書き込みの binding は文と cause を維持する", async () => {
  const error = new Error("write failed");
  await check(
    {
      name: "write",
      description: "write",
      execute: async () => {
        throw error;
      },
    },
    error.message,
    null,
    error,
  );
});

it("送らない SQL の拒否は read_failed にする", async () => {
  const dbExecute = vi.fn();
  const client = createMainReadDb({ identity, backend: { dbExecute } });
  const error = await client("SELECT * FROM not_allowed", [], "all").catch(
    (e) => e,
  );
  expect(error).toMatchObject({
    name: "MainReadError",
    code: "table-not-allowed",
  });
  expect(dbExecute).not.toHaveBeenCalled();
  const { agentReadFailureCode } =
    await import("../shared/agentToolFailure.js");
  expect(agentReadFailureCode(error)).toBe("read_failed");
});

it("符号は最初に一致した段で決め、種類とともに四段まで辿る", async () => {
  const { agentReadFailureCode: code, agentToolErrorKind: kind } =
    await import("../shared/agentToolFailure.js");
  const wrap = (cause: unknown) => new Error("outer", { cause });
  const four = (e: unknown) => wrap(wrap(wrap(e)));
  const ipc = { name: "IpcInvokeError", code: "IPC_TIMEOUT" };
  expect(code(four(ipc))).toBe("read_timeout");
  expect(code(wrap(four(ipc)))).toBe("read_failed");
  expect(code({ name: "MainReadError", code: "scope", cause: ipc })).toBe(
    "read_failed",
  );
  expect(code({ ...ipc, code: "timeout", cause: ipc })).toBe("read_failed");
  expect(code({ name: "MainReadError", code: "result-key", cause: ipc })).toBe(
    "read_invalid",
  );
  for (const value of [
    null,
    {},
    "timeout",
    { code: "IPC_TIMEOUT" },
    {
      get name() {
        throw new Error();
      },
    },
    {
      name: "IpcInvokeError",
      get code() {
        throw new Error();
      },
    },
  ])
    expect(code(value)).toBe("read_failed");
  const read = vi.fn(() => {
    throw new Error();
  });
  const outer = wrap(ipc);
  for (const key of ["message", "stack", "query", "params"])
    Object.defineProperty(outer, key, { get: read });
  expect(code(outer)).toBe("read_timeout");
  expect(kind(outer)).toBe("Error");
  expect(read).not.toHaveBeenCalled();
  for (const Type of [TypeError, RangeError, SyntaxError, ReferenceError]) {
    expect(kind(four(new Type()))).toBe(Type.name);
    expect(kind(wrap(four(new Type())))).toBe("Error");
  }
  expect(kind({ cause: new TypeError() })).toBe("unknown");
  expect(kind(new RangeError("", { cause: new SyntaxError() }))).toBe(
    "RangeError",
  );
});

it("cause の循環と getter の例外は判定不能として扱う", async () => {
  const { agentReadFailureCode, agentToolErrorKind } =
    await import("../shared/agentToolFailure.js");
  const cycle = new Error();
  cycle.cause = cycle;
  const getter = Object.defineProperty(new Error(), "cause", {
    get() {
      throw new Error();
    },
  });
  for (const error of [cycle, getter]) {
    expect(agentReadFailureCode(error)).toBe("read_failed");
    expect(agentToolErrorKind(error)).toBe("unknown");
  }
});

async function turn(
  name:
    | "search_scenes"
    | "get_ui_state"
    | "get_app_help"
    | "get_app_help_index",
  guidance = false,
) {
  const events: AiAuditEventInput[] = [];
  const log = vi.fn();
  const input =
    name === "search_scenes"
      ? { query: "test" }
      : name === "get_app_help"
        ? { id: "id" }
        : {};
  const send = vi
    .fn()
    .mockResolvedValueOnce(
      JSON.stringify({
        blocks: [{ type: "tool_use", id: "call", name, input }],
        stopReason: "tool_use",
      }),
    )
    .mockResolvedValue(
      JSON.stringify({
        blocks: [{ type: "text", content: "Done." }],
        stopReason: "end_turn",
      }),
    );
  const endpoint = (id: number) =>
    Object.assign(new EventEmitter(), {
      id,
      isDestroyed: () => false,
      webContents: {},
    });
  const context = {
    sender: endpoint(1),
    win: endpoint(2),
    callerIdentity: identity,
  };
  const owner = createMastraTurnOwner({
    open: true,
    appVersion: "test",
    log,
    tokenizer: createPerCodePointTokenizer(),
    backend: {
      aiAuditAppendBatch: async (
        _path: string,
        _project: string,
        batch: AiAuditEventInput[],
      ) => {
        events.push(...batch);
        return JSON.stringify({ insertedCount: batch.length });
      },
      getAiSettings: async () => JSON.stringify({ provider: "anthropic" }),
      abortChatStream: async () => true,
      sendAgentMessage: send,
      dbExecute: async (sql: string) => {
        if (sql.includes("ai_policy"))
          return answer([
            {
              ai_policy: JSON.stringify({
                preset: "full",
                toggles: {
                  chat: true,
                  bodyWrite: true,
                  analysis: true,
                  structureWrite: true,
                  knowledgeWrite: true,
                },
              }),
            },
          ]);
        return answer();
      },
      ftsSearch: async () => {
        throw new Error(text);
      },
    } as unknown as NapiBackendLike,
    secrets: { resolveApiKeyForRequest: () => "test" },
    profile: {
      restricted: false,
      activating: false,
      unavailable: false,
      isIssuedCallerIdentity: (v) => v === identity,
    },
    loadRuntime: () => import("./mastra/agentRuntime.js"),
    loadReadBindings: () => import("./mastraTurnReadBindings.js"),
    sendQuestion: (_, question) => {
      if (!guidance) return false;
      void owner.answer(context, {
        requestId: question.requestId,
        result: {
          toolCallId: question.toolCallId,
          name: question.toolName,
          error: "Unknown help id",
          summary: "renderer summary",
          content: null,
          tokensUsed: 0,
        },
      });
      return true;
    },
  });
  const result = await owner.start(context, { ...request, tools: [name] });
  expect(result.status).toBe("completed");
  if (result.status !== "completed") throw new Error("turn failed");
  expect(send).toHaveBeenCalledTimes(2);
  const messages = send.mock.calls[1]![0].messages;
  const summary = result.loopResult?.toolCallRecords[0]?.resultSummary;
  return { messages, events, summary, logs: log.mock.calls };
}

it("runtime は読みの失敗を一行だけ記録し、次の送信と監査には固定の文を使う", async () => {
  const { messages, events, summary, logs } = await turn("search_scenes");
  const prepared = events.filter((e) => e.eventType === "request.prepared");
  expect(prepared).toHaveLength(2);
  for (const marker of markers)
    expect(JSON.stringify([messages, events, summary, logs])).not.toContain(
      marker,
    );
  for (const value of [messages, prepared[1]])
    expect(JSON.stringify(value)).toContain(`Error: ${failed}`);
  expect(summary).toBe(failed);
  expect(
    logs.filter(([, line]) => line.includes("tool=search_scenes")),
  ).toEqual([["warn", "mastra: read_failed tool=search_scenes kind=Error"]]);
}, 30000);

it.each(["get_ui_state", "get_app_help_index", "get_app_help"] as const)(
  "%s の UI の送達失敗と応答の案内を区別する",
  async (name) => {
    const failure = await turn(name);
    expect(failure.summary).toBe(failed);
    expect(JSON.stringify(failure.messages)).toContain(`Error: ${failed}`);
    const guidance = await turn(name, true);
    expect(guidance.summary).toBe("renderer summary");
    expect(JSON.stringify(guidance.messages)).toContain(
      "Error: Unknown help id",
    );
    expect(JSON.stringify(guidance.logs)).not.toContain(`tool=${name}`);
  },
);
