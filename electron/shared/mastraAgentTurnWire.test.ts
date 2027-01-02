// MP-3b (DR-MP3-4, -24): the wire of the Mastra agent turn route. The parser
// is exact (keys, UUID, text only, supported provider, tool 0, bounds) and
// echoes no value of a request.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  AGENT_WIRE_ARG_KEYS,
  type AgentAdapterOwnedKey,
} from "../main/mastra/agentWire.js";
import { allowedAgentProviders } from "../main/mastra/agentModelPolicy.js";
import { M4_READ_TOOL_NAMES } from "./agentReadToolDefinitions.js";
import {
  createMastraUiToolDefinitions,
  MASTRA_UI_TOOL_NAMES,
} from "./mastraUiToolDefinitions.js";
import {
  createMastraWriteToolDefinitions,
  MASTRA_AGENT_WRITE_TOOL_NAMES,
} from "./mastraWriteToolDefinitions.js";
import { SOURCE_CHAT_MESSAGE_TOOLS } from "./sourceChatMessageTools.js";
import {
  HOLD_EVENT_STICKIES,
  RESERVE_REPLY_ROW,
  hasMastraAgentTurnForbiddenKey,
  isMastraAgentTurnCommand,
  MASTRA_AGENT_TURN_CANCEL_COMMAND,
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_ANSWER_CONTENT_UTF16_MAX,
  MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS,
  MASTRA_AGENT_TURN_QUESTION_ARRAY_MAX,
  MASTRA_AGENT_TURN_QUESTION_FIELD_UTF16_MAX,
  MASTRA_AGENT_TURN_QUESTION_OPTIONS_MAX,
  MASTRA_AGENT_TURN_QUESTION_TEXT_UTF16_MAX,
  MASTRA_AGENT_TURN_PROPOSE_BODY_TEXT_UTF16_MAX,
  MASTRA_AGENT_TURN_TOOLS_MAX,
  MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
  MASTRA_AGENT_TURN_CONTROL_MESSAGE_UTF16_MAX,
  MASTRA_AGENT_TURN_FALLBACK_SYSTEM_UTF16_MAX,
  MASTRA_AGENT_TURN_FULLY_INJECTED_IDS_MAX,
  MASTRA_AGENT_TURN_COMMANDS,
  MASTRA_AGENT_TURN_FORBIDDEN_KEYS,
  MASTRA_AGENT_TURN_ID_UTF16_MAX,
  MASTRA_AGENT_TURN_LOOP_NUMBER_MAX,
  MASTRA_AGENT_TURN_CONTEXT_NUMBER_MAX,
  MASTRA_AGENT_TURN_LOOP_MAX_TOOL_CALLS,
  MASTRA_AGENT_TURN_LOOP_MAX_USER_QUESTIONS,
  MASTRA_AGENT_TURN_LOOP_RESULT_ARRAY_MAX,
  MASTRA_AGENT_TURN_LOOP_RESULT_JSON_DEPTH_MAX,
  MASTRA_AGENT_TURN_LOOP_RESULT_JSON_NODES_MAX,
  MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX,
  MASTRA_AGENT_TURN_MESSAGES_MAX,
  MASTRA_AGENT_TURN_PROVIDERS,
  MASTRA_AGENT_TURN_REFUSAL_REASONS,
  MASTRA_AGENT_TURN_ROUTE_JSON_DEPTH_MAX,
  MASTRA_AGENT_TURN_ROUTE_KEYS,
  MASTRA_AGENT_TURN_REQUEST_MAX_OUTPUT_TOKENS_MAX,
  MASTRA_AGENT_TURN_SEGMENTS_MAX,
  MASTRA_AGENT_TURN_STOPPED_REASONS,
  MASTRA_AGENT_TURN_START_COMMAND,
  MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX,
  parseMastraAgentTurnLoopResult,
  mastraAgentTurnRefusalValue,
  parseMastraAgentTurnCancelRequest,
  parseMastraAgentTurnAnswerRequest,
  parseMastraAgentTurnAnswerResult,
  parseMastraAgentTurnCancelResult,
  parseMastraAgentTurnProgressPayload,
  parseMastraAgentTurnQuestionPayload,
  parseMastraAgentTurnStartRequest,
  parseMastraAgentTurnStartResult,
} from "./mastraAgentTurnWire.js";

const TURN_ID = "8f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a";
const REQUEST_ID = "0f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a";

const PROGRESS_USAGE = {
  contextTokens: 6,
  toolTokens: 2,
  envelopeTokens: 1,
  safetyMarginTokens: 1,
  inputTokens: 9,
  outputReservedTokens: 2,
  reservedTotalTokens: 12,
  contextWindow: 14,
  remainingTokens: 2,
  overflowTokens: 0,
};

function progress(
  event: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return { turnId: TURN_ID, sequence: 1, event, ...overrides };
}

function route(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  };
}

function loop(overrides: Record<string, unknown> = {}) {
  return {
    tokenBudget: 2000,
    maxToolCalls: 10,
    maxUserQuestions: 8,
    contextWindow: 8000,
    requestMaxOutputTokens: 4096,
    language: "ja",
    controlMessages: {
      callLimitMessage: "calls",
      tokenBudgetMessage: "tokens",
      userQuestionLimitMessage: "questions",
    },
    fallbackSystem: "system",
    ...overrides,
  };
}

function start(overrides: Record<string, unknown> = {}) {
  return {
    turnId: TURN_ID,
    chatSessionId: "session-1",
    writerSessionId: "writer-session-1",
    projectId: "project-1",
    projectLoaded: true,
    currentSceneId: "scene-1",
    chatMessageId: "message-1",
    userMessageId: "user-1",
    messages: [
      { role: "system", content: "You write." },
      { role: "user", content: "Continue." },
    ],
    route: route(),
    systemCacheSegments: ["a", "b"],
    systemVolatileTail: "tail",
    fullyInjectedIds: [],
    loop: loop(),
    tools: [],
    ...overrides,
  };
}

describe("調べ役の要求と進捗", () => {
  const tools = ["run_research"];
  const research = { instructions: "read", limitMessage: "limit" };
  it("道具と二つの文を対にして Agent の回だけで受ける", () => {
    expect(issueOf(start())).toBeNull();
    expect(issueOf(start({ tools, loop: loop({ research }) }))).toBeNull();
    expect(issueOf(start({ tools }))).not.toBeNull();
    expect(issueOf(start({ loop: loop({ research }) }))).not.toBeNull();
    expect(
      issueOf(start({ agentOff: true, tools, loop: loop({ research }) })),
    ).not.toBeNull();
    for (const value of [
      null,
      undefined,
      {},
      { instructions: "read" },
      { ...research, task: "extra" },
    ]) {
      expect(
        issueOf(start({ tools, loop: loop({ research: value }) })),
      ).not.toBeNull();
    }
  });

  it.each(["instructions", "limitMessage"])(
    "%s の型と単独・合計の長さを調べる",
    (key) => {
      const check = (text: unknown, fallbackSystem = "system") =>
        issueOf(
          start({
            tools,
            loop: loop({
              research: { ...research, [key]: text },
              fallbackSystem,
            }),
          }),
        );
      const max = "x".repeat(MASTRA_AGENT_TURN_CONTROL_MESSAGE_UTF16_MAX);
      expect(check(max)).toBeNull();
      expect(check(0)).not.toBeNull();
      expect(check(max + "x")).not.toBeNull();
      const system = "s".repeat(
        MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX - max.length,
      );
      expect(check("", system)).toBeNull();
      expect(check(max, system)).not.toBeNull();
    },
  );

  it("開始・読み・終了で許された鍵だけを受け、終了だけは使用量を要する", () => {
    const usage = {
      tokensIn: 1,
      tokensOut: null,
      cost: 0.1,
      cacheReadTokens: null,
      cacheWriteTokens: 0,
      totalTokens: 3,
      requestCount: 1,
      normalizedActualInputTokens: 1,
      estimatedInputTokens: 5,
      deltaInputTokens: -4,
    };
    const started = {
      kind: "research",
      phase: "started",
      totalCalls: 0,
      maxCalls: 5,
    };
    const tool = {
      ...started,
      phase: "tool",
      totalCalls: 1,
      toolName: "get_ui_state",
    };
    const finished = { ...started, phase: "finished", totalCalls: 1 };
    for (const event of [
      started,
      tool,
      { ...tool, toolName: "get_codex_entry" },
      { ...finished, usage },
      {
        ...finished,
        usage: {
          ...usage,
          normalizedActualInputTokens: null,
          deltaInputTokens: null,
        },
      },
    ]) {
      expect(parseMastraAgentTurnProgressPayload(progress(event)).ok).toBe(
        true,
      );
    }
    for (const event of [
      { ...started, task: "extra" },
      { ...started, usage },
      { ...started, maxCalls: 0 },
      { ...started, phase: "other" },
      { ...started, toolName: "get_ui_state" },
      { ...tool, usage },
      { ...tool, toolName: "run_research" },
      { ...tool, toolName: "ask_user" },
      { ...tool, toolName: "other" },
      { ...tool, totalCalls: -1 },
      finished,
      { ...finished, usage, toolName: "get_ui_state" },
      { ...finished, usage: { ...usage, text: "extra" } },
      ...[
        { tokensIn: -1 },
        { cost: Infinity },
        { tokensOut: "1" },
        { requestCount: null },
        { totalTokens: 1.5 },
      ].map((invalid) => ({ ...finished, usage: { ...usage, ...invalid } })),
    ])
      expect(parseMastraAgentTurnProgressPayload(progress(event)).ok).toBe(
        false,
      );
  });
});

it("Agent オフの明示は true と道具なしの組だけ受ける", () => {
  expect(parseMastraAgentTurnStartRequest(start({ agentOff: true })).ok).toBe(
    true,
  );
  for (const extra of [
    { agentOff: "true" },
    { agentOff: true, tools: ["list_chapters"] },
  ]) {
    expect(parseMastraAgentTurnStartRequest(start(extra)).ok).toBe(false);
  }
});

it.each(["anthropic", "openai", "openrouter"])(
  "Agent オフでも %s を受ける",
  (provider) => {
    expect(issueOf(start({ agentOff: true, route: route({ provider }) }))).toBe(
      null,
    );
  },
);

it.each(["ollama", "openai-compatible", "sakana", "ai-novelist"])(
  "Agent オフでは native でも %s を断る",
  (provider) => {
    const request = start({
      agentOff: true,
      route: route({
        provider,
        apiVariant: provider === "ai-novelist" ? "v1" : null,
        resolvedToolProtocol: "native",
      }),
    });
    expect(issueOf(request)).toBe("provider");
  },
);

it.each(MASTRA_AGENT_TURN_PROVIDERS)(
  "%s の通常 Agent の受付は Main の提供元方針に従う",
  (provider) => {
    for (const protocol of ["native", "hermes", undefined] as const) {
      for (const apiVariant of [null, "legacy", "v1", "v2", "responses"]) {
        const selection = {
          provider,
          apiVariant,
          ...(protocol && { resolvedToolProtocol: protocol }),
        };
        const allowed = allowedAgentProviders(selection).includes(provider);
        expect(
          issueOf(start({ route: route(selection) })),
          JSON.stringify(selection),
        ).toBe(allowed ? null : "provider");
      }
    }
    const invalid = route({ provider, resolvedToolProtocol: "auto" });
    expect(issueOf(start({ route: invalid }))).not.toBeNull();
  },
);

function question(overrides: Record<string, unknown> = {}) {
  return {
    turnId: TURN_ID,
    requestId: REQUEST_ID,
    toolCallId: "call-1",
    toolName: "get_ui_state",
    args: {},
    deadlineAt: Date.now() + 5_000,
    ...overrides,
  };
}

function questionResult(overrides: Record<string, unknown> = {}) {
  return {
    requestId: REQUEST_ID,
    result: {
      toolCallId: "call-1",
      name: "get_ui_state",
      content: { panels: [] },
      summary: "Current UI state",
      tokensUsed: 3,
    },
    ...overrides,
  };
}

function issueOf(value: unknown): string | null {
  const parsed = parseMastraAgentTurnStartRequest(value);
  return parsed.ok ? null : parsed.issue;
}

function loopResult(overrides: Record<string, unknown> = {}) {
  return {
    finalText: "done",
    toolCallRecords: [
      {
        name: "get_scene",
        params: { sceneId: "scene-1" },
        resultSummary: "Read scene",
        tokensUsed: 3,
      },
    ],
    stoppedReason: "completed",
    usage: { totalTokens: 3, tokensIn: null, tokensOut: null, cost: null },
    citations: [{ url: "https://example.test/source" }],
    finalThinkingBlocks: [{ thinking: "", signature: "sig" }],
    ...overrides,
  };
}

describe("the commands and the refusal set", () => {
  it("names the two commands and the six refusal reasons, closed", () => {
    expect(MASTRA_AGENT_TURN_COMMANDS).toEqual([
      "mastra_agent_turn_start",
      "mastra_agent_turn_cancel",
    ]);
    expect(MASTRA_AGENT_TURN_REFUSAL_REASONS).toEqual([
      "gate-closed",
      "restricted",
      "unsupported",
      "busy",
      "sender-refused",
      "invalid",
    ]);
    expect(isMastraAgentTurnCommand(MASTRA_AGENT_TURN_START_COMMAND)).toBe(
      true,
    );
    expect(isMastraAgentTurnCommand(MASTRA_AGENT_TURN_CANCEL_COMMAND)).toBe(
      true,
    );
    expect(isMastraAgentTurnCommand("send_agent_message")).toBe(false);
    expect(isMastraAgentTurnCommand(undefined)).toBe(false);
  });

  it("builds a typed refusal per command", () => {
    expect(
      mastraAgentTurnRefusalValue("mastra_agent_turn_start", "busy"),
    ).toEqual({
      status: "refused",
      command: "start",
      reason: "busy",
    });
    expect(
      mastraAgentTurnRefusalValue("mastra_agent_turn_cancel", "gate-closed"),
    ).toEqual({ status: "refused", command: "cancel", reason: "gate-closed" });
  });

  it("閉じた図の定義を拒み、Mastra UI の全定義は従来の bytes のまま", () => {
    const golden = readFileSync(
      new URL(
        "../../src/features/chat/agent/__fixtures__/legacyReadGolden/definitions.agent-tools.bytes.txt",
        import.meta.url,
      ),
      "utf8",
    );
    const names = new Set<string>(MASTRA_UI_TOOL_NAMES);
    const lines = golden
      .trimEnd()
      .split("\n")
      .filter((line) => names.has(JSON.parse(line).name));
    expect(
      createMastraUiToolDefinitions().map((tool) => JSON.stringify(tool)),
    ).toEqual(lines);
    expect(issueOf(start({ tools: ["show_figure"] }))).toBe("tools");
    expect(issueOf(start({ tools: ["show_page"] }))).toBe("tools");
  });

  it("supports the seven providers of the adapter", () => {
    expect(MASTRA_AGENT_TURN_PROVIDERS).toEqual([
      "anthropic",
      "openai",
      "openrouter",
      "ollama",
      "openai-compatible",
      "sakana",
      "ai-novelist",
    ]);
  });

  it("the route's keys are the adapter's route keys (the wire does not drift from AgentWireArgs)", () => {
    const adapterRoute = (AGENT_WIRE_ARG_KEYS as readonly string[]).filter(
      (key) =>
        !(
          [
            "messages",
            "tools",
            "systemCacheSegments",
            "systemVolatileTail",
            "chatMessageId",
            "auditContext",
            "callerIdentity",
          ] satisfies AgentAdapterOwnedKey[] as string[]
        ).includes(key),
    );
    expect([...MASTRA_AGENT_TURN_ROUTE_KEYS].sort()).toEqual(
      [...adapterRoute].sort(),
    );
  });
});

describe("parseMastraAgentTurnStartRequest", () => {
  it("accepts the exact request and returns the same object", () => {
    const request = start();
    const parsed = parseMastraAgentTurnStartRequest(request);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toBe(request);
  });

  it("開始時の表示状態は省略または boolean だけを受ける", () => {
    for (const sessionVisible of [false, true]) {
      expect(issueOf(start({ sessionVisible }))).toBeNull();
    }
    for (const sessionVisible of [undefined, null, 1, "false"]) {
      expect(issueOf(start({ sessionVisible }))).toBe("session-visible");
    }
  });

  it("accepts null segments and tail, all supported providers and the optional route keys", () => {
    for (const provider of MASTRA_AGENT_TURN_PROVIDERS) {
      expect(
        issueOf(
          start({
            route: route({
              provider,
              apiVariant: provider === "ai-novelist" ? "v1" : null,
              requestMaxOutputTokens: 4096,
              resolvedToolProtocol: "native",
              thinking: { type: "enabled", budget: 1024 },
              webSearch: { enabled: true, domains: ["a.example"] },
              reasoningEnabled: true,
            }),
            systemCacheSegments: null,
            systemVolatileTail: null,
          }),
        ),
      ).toBeNull();
    }
  });

  it("refuses a value that is not an object, an array and a class instance", () => {
    for (const value of [null, undefined, "x", 1, [], new Date(), new Map()]) {
      expect(issueOf(value)).toBe("not-object");
    }
  });

  it("is exact on keys: an unknown key and a missing key", () => {
    expect(issueOf({ ...start(), extra: 1 })).toBe("unknown-key");
    for (const key of [
      "turnId",
      "chatSessionId",
      "writerSessionId",
      "projectId",
      "projectLoaded",
      "currentSceneId",
      "chatMessageId",
      "userMessageId",
      "messages",
      "route",
      "systemCacheSegments",
      "systemVolatileTail",
      "fullyInjectedIds",
      "loop",
      "tools",
    ]) {
      const request: Record<string, unknown> = start();
      delete request[key];
      expect(issueOf(request), key).toBe("missing-key");
    }
    // An own `__proto__` key is an unknown key, not a prototype.
    const polluted = JSON.parse(`{"__proto__":{"x":1}}`) as Record<
      string,
      unknown
    >;
    expect(issueOf({ ...start(), ...polluted })).toBe("unknown-key");
  });

  it("refuses what is Main's: capability, auditContext, pathId, executionId, callerIdentity", () => {
    expect([...MASTRA_AGENT_TURN_FORBIDDEN_KEYS].sort()).toEqual(
      [
        "auditContext",
        "callerIdentity",
        "capabilities",
        "capability",
        "executionId",
        "pathId",
      ].sort(),
    );
    for (const key of MASTRA_AGENT_TURN_FORBIDDEN_KEYS) {
      expect(issueOf({ ...start(), [key]: "x" }), key).toBe("forbidden-key");
    }
    // Inside the route and a message too.
    expect(issueOf(start({ route: route({ pathId: "x" }) }))).toBe(
      "forbidden-key",
    );
    expect(
      issueOf(
        start({ messages: [{ role: "user", content: "a", capability: "x" }] }),
      ),
    ).toBe("forbidden-key");
  });

  it("does not see Main's own sidecar: a non-enumerable callerIdentity is skipped", () => {
    // The router defines the identity as a non-enumerable property on the
    // dispatch arguments; the parser must accept such an object.
    const request = { ...start() };
    Object.defineProperty(request, "callerIdentity", {
      value: { senderId: 1 },
      enumerable: false,
    });
    expect(issueOf(request)).toBeNull();
    // The same key, enumerable, is a forgery.
    expect(issueOf({ ...start(), callerIdentity: { senderId: 1 } })).toBe(
      "forbidden-key",
    );
  });

  it("refuses an accessor and an enumerable symbol key (not plain wire data)", () => {
    const withGetter = { ...start() };
    Object.defineProperty(withGetter, "chatSessionId", {
      get: () => "s",
      enumerable: true,
    });
    expect(issueOf(withGetter)).toBe("not-object");
    expect(issueOf({ ...start(), [Symbol("x")]: 1 })).toBe("not-object");
  });

  it("requires a canonical lower-case UUID turn ID", () => {
    for (const turnId of [
      "",
      "turn-1",
      TURN_ID.toUpperCase(),
      TURN_ID.slice(1),
      ` ${TURN_ID}`,
      "8f14e45f-ceea-967e-a5d4-1b9c6d0e2f3a",
      1,
      null,
    ]) {
      expect(issueOf(start({ turnId })), String(turnId)).toBe("turn-id");
    }
  });

  // MP-4a (DR-MP4-1): the three scope fields. Their form is checked, never
  // their existence, and the value the parser returns is the renderer's own.
  const BAD_SCOPE_IDS: readonly unknown[] = [
    "",
    " ",
    " p",
    "p ",
    "\tp",
    "p\n",
    // C1 NEL: Rust's `trim()` strips it, JS's does not; refused at the edge...
    "\u0085p",
    "p\u0085",
    // ...and anywhere else (the two `trim`s then agree on what passes).
    "p\u0085q",
    "p\u0000q",
    "p\u001fq",
    "p\u007fq",
    "p\u009fq",
    "p\u2028q",
    "p\u2029q",
    "\ufeffp",
    "\u00a0p",
    "\u3000p",
    null,
    undefined,
    7,
    {},
    ["p"],
    "p".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX + 1),
  ];

  it("requires a trimmed, bounded, control-free, non-empty projectId", () => {
    for (const projectId of BAD_SCOPE_IDS) {
      expect(issueOf(start({ projectId })), String(projectId)).toBe(
        "project-id",
      );
    }
    for (const projectId of [
      "p",
      "project-1",
      "8f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a",
      "p q",
      "プロジェクト",
      "p".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX),
    ]) {
      expect(issueOf(start({ projectId })), projectId).toBeNull();
    }
  });

  it('leaves "default-project" admission to the owner', () => {
    expect(issueOf(start({ projectId: "default-project" }))).toBeNull();
    expect(
      issueOf(start({ projectId: "default-project", projectLoaded: false })),
    ).toBeNull();
  });

  it("requires a boolean projectLoaded without coercion", () => {
    for (const projectLoaded of [null, undefined, 0, 1, "true", {}, []]) {
      expect(issueOf(start({ projectLoaded }))).toBe("project-loaded");
    }
  });

  it("requires a trimmed, bounded, control-free, non-empty chatMessageId", () => {
    for (const chatMessageId of BAD_SCOPE_IDS) {
      expect(issueOf(start({ chatMessageId })), String(chatMessageId)).toBe(
        "chat-message-id",
      );
    }
    expect(issueOf(start({ chatMessageId: "msg-1" }))).toBeNull();
  });

  it("takes currentSceneId as a string or null; an empty string is null", () => {
    expect(issueOf(start({ currentSceneId: "scene-1" }))).toBeNull();
    const nullScene = start({ currentSceneId: null });
    const parsedNull = parseMastraAgentTurnStartRequest(nullScene);
    expect(parsedNull.ok && parsedNull.value).toBe(nullScene);
    // An empty string is read as null; only that field changes, and the
    // renderer's own object is not mutated.
    const empty = start({ currentSceneId: "" });
    const parsedEmpty = parseMastraAgentTurnStartRequest(empty);
    expect(parsedEmpty.ok).toBe(true);
    if (parsedEmpty.ok) {
      expect(parsedEmpty.value).toEqual({ ...empty, currentSceneId: null });
      expect(parsedEmpty.value.currentSceneId).toBeNull();
    }
    expect(empty.currentSceneId).toBe("");
    // A non-empty value is checked as an ID; a type mismatch is refused, not coerced.
    for (const currentSceneId of BAD_SCOPE_IDS.filter(
      (value) => value !== "" && value !== null,
    )) {
      expect(issueOf(start({ currentSceneId })), String(currentSceneId)).toBe(
        "current-scene-id",
      );
    }
    expect(issueOf(start({ currentSceneId: undefined }))).toBe(
      "current-scene-id",
    );
    expect(issueOf(start({ currentSceneId: false }))).toBe("current-scene-id");
  });

  it("requires a bounded user message ID with the same form as the assistant ID", () => {
    for (const userMessageId of BAD_SCOPE_IDS) {
      expect(issueOf(start({ userMessageId }))).toBe("user-message-id");
    }
    expect(issueOf(start({ userMessageId: "user-1" }))).toBeNull();
  });

  it("the start request has fifteen exact required keys", () => {
    const wire = readFileSync(
      new URL("./mastraAgentTurnWire.ts", import.meta.url),
      "utf8",
    );
    const keys = /const START_KEYS = \[([^\]]*)\]/u
      .exec(wire)?.[1]
      ?.match(/"([A-Za-z]+)"/gu);
    expect(keys).toHaveLength(15);
    expect(Object.keys(start()).sort()).toEqual(
      keys?.map((key) => key.slice(1, -1)).sort(),
    );
  });

  it("requires the new fields and rejects unknown or prototype-like loop keys", () => {
    for (const key of ["fullyInjectedIds", "loop"]) {
      const request: Record<string, unknown> = start();
      delete request[key];
      expect(issueOf(request), key).toBe("missing-key");
    }
    expect(issueOf(start({ extra: 1 }))).toBe("unknown-key");
    expect(issueOf(start({ constructor: {} }))).toBe("unknown-key");
    expect(issueOf(start({ loop: loop({ extra: 1 }) }))).toBe("unknown-key");
    expect(issueOf(start({ loop: loop({ constructor: {} }) }))).toBe(
      "unknown-key",
    );
    const pollutedLoop = JSON.parse('{"__proto__":{"x":1}}') as object;
    expect(issueOf(start({ loop: { ...loop(), ...pollutedLoop } }))).toBe(
      "unknown-key",
    );
  });

  it("bounds fullyInjectedIds by count, ID shape, and uniqueness", () => {
    expect(MASTRA_AGENT_TURN_FULLY_INJECTED_IDS_MAX).toBe(65_536);
    expect(issueOf(start({ fullyInjectedIds: null }))).toBe(
      "fully-injected-ids",
    );
    expect(issueOf(start({ fullyInjectedIds: [1] }))).toBe(
      "fully-injected-ids",
    );
    expect(issueOf(start({ fullyInjectedIds: [" id"] }))).toBe(
      "fully-injected-ids",
    );
    expect(issueOf(start({ fullyInjectedIds: [""] }))).toBe(
      "fully-injected-ids",
    );
    expect(issueOf(start({ fullyInjectedIds: ["x"] }))).toBeNull();
    expect(issueOf(start({ fullyInjectedIds: ["same", "same"] }))).toBe(
      "fully-injected-ids",
    );
    for (const forbidden of [
      "\u0000",
      "\u001f",
      "\u007f",
      "\u0085",
      "\u009f",
      "\u2028",
      "\u2029",
      "\ufeff",
    ]) {
      expect(issueOf(start({ fullyInjectedIds: [`id${forbidden}x`] }))).toBe(
        "fully-injected-ids",
      );
    }
    expect(
      issueOf(
        start({
          fullyInjectedIds: ["x".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX)],
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          fullyInjectedIds: ["x".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX + 1)],
        }),
      ),
    ).toBe("fully-injected-ids");
    const maximum = Array.from({ length: 65_536 }, (_, index) => `id-${index}`);
    expect(issueOf(start({ fullyInjectedIds: maximum }))).toBeNull();
    expect(
      issueOf(start({ fullyInjectedIds: [...maximum, "one-too-many"] })),
    ).toBe("fully-injected-ids");
  });

  it("checks loop numeric types and the inclusive boundaries", () => {
    expect(MASTRA_AGENT_TURN_LOOP_NUMBER_MAX).toBe(1_000_000_000);
    expect(MASTRA_AGENT_TURN_CONTEXT_NUMBER_MAX).toBe(Number.MAX_SAFE_INTEGER);
    expect(MASTRA_AGENT_TURN_LOOP_MAX_TOOL_CALLS).toBe(25);
    expect(MASTRA_AGENT_TURN_LOOP_MAX_USER_QUESTIONS).toBe(1_000_000_000);
    expect(MASTRA_AGENT_TURN_REQUEST_MAX_OUTPUT_TOKENS_MAX).toBe(4_294_967_295);
    for (const [key, maximum] of [
      ["tokenBudget", MASTRA_AGENT_TURN_CONTEXT_NUMBER_MAX],
      ["maxToolCalls", MASTRA_AGENT_TURN_LOOP_MAX_TOOL_CALLS],
      ["maxUserQuestions", MASTRA_AGENT_TURN_LOOP_MAX_USER_QUESTIONS],
      ["contextWindow", MASTRA_AGENT_TURN_CONTEXT_NUMBER_MAX],
    ] as const) {
      for (const value of [null, "1", true, 0, -1, 1.5, NaN, Infinity]) {
        expect(
          issueOf(start({ loop: loop({ [key]: value }) })),
          `${key}:${value}`,
        ).toBe("loop");
      }
      expect(issueOf(start({ loop: loop({ [key]: 1 }) })), key).toBeNull();
      expect(
        issueOf(start({ loop: loop({ [key]: maximum }) })),
        key,
      ).toBeNull();
      expect(issueOf(start({ loop: loop({ [key]: maximum + 1 }) })), key).toBe(
        "loop",
      );
    }
    expect(
      issueOf(
        start({
          loop: loop({ requestMaxOutputTokens: 0 }),
        }),
      ),
    ).toBe("loop");
    expect(
      issueOf(
        start({
          loop: loop({ requestMaxOutputTokens: 1 }),
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          loop: loop({
            requestMaxOutputTokens: 4_294_967_295,
          }),
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          loop: loop({
            requestMaxOutputTokens: 4_294_967_296,
          }),
        }),
      ),
    ).toBe("loop");
  });

  it("requires the loop message set, language, and bounded strings", () => {
    expect(MASTRA_AGENT_TURN_CONTROL_MESSAGE_UTF16_MAX).toBe(
      MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX,
    );
    expect(MASTRA_AGENT_TURN_FALLBACK_SYSTEM_UTF16_MAX).toBe(
      MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX,
    );
    for (const value of [null, [], "loop"]) {
      expect(issueOf(start({ loop: value }))).toBe("loop");
    }
    for (const language of ["ja", "en"]) {
      expect(issueOf(start({ loop: loop({ language }) }))).toBeNull();
    }
    for (const language of [null, "fr", 1]) {
      expect(issueOf(start({ loop: loop({ language }) }))).toBe("loop");
    }
    for (const key of [
      "tokenBudget",
      "maxToolCalls",
      "maxUserQuestions",
      "contextWindow",
      "requestMaxOutputTokens",
      "language",
      "controlMessages",
      "fallbackSystem",
    ]) {
      const value: Record<string, unknown> = loop();
      delete value[key];
      expect(issueOf(start({ loop: value })), key).toBe("loop");
    }
    for (const key of [
      "callLimitMessage",
      "tokenBudgetMessage",
      "userQuestionLimitMessage",
    ]) {
      const controlMessages = {
        callLimitMessage: "calls",
        tokenBudgetMessage: "tokens",
        userQuestionLimitMessage: "questions",
      } as Record<string, unknown>;
      delete controlMessages[key];
      expect(issueOf(start({ loop: loop({ controlMessages }) })), key).toBe(
        "loop",
      );
      expect(
        issueOf(
          start({
            loop: loop({
              controlMessages: { ...controlMessages, [key]: null },
            }),
          }),
        ),
      ).toBe("loop");
      const maximum = "m".repeat(MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX);
      const fullControls = {
        callLimitMessage: "calls",
        tokenBudgetMessage: "tokens",
        userQuestionLimitMessage: "questions",
        [key]: maximum,
      };
      expect(
        issueOf(start({ loop: loop({ controlMessages: fullControls }) })),
      ).toBe(null);
      expect(
        issueOf(
          start({
            loop: loop({
              controlMessages: {
                ...fullControls,
                [key]: `${maximum}m`,
              },
            }),
          }),
        ),
      ).toBe("loop");
    }
    expect(
      issueOf(
        start({
          loop: loop({
            controlMessages: {
              callLimitMessage: "calls",
              tokenBudgetMessage: "tokens",
              userQuestionLimitMessage: "questions",
              constructor: "x",
            },
          }),
        }),
      ),
    ).toBe("unknown-key");
    const fallbackMaximum = "s".repeat(
      MASTRA_AGENT_TURN_FALLBACK_SYSTEM_UTF16_MAX,
    );
    expect(
      issueOf(
        start({
          messages: [{ role: "user", content: "" }],
          systemCacheSegments: null,
          systemVolatileTail: null,
          loop: loop({
            controlMessages: {
              callLimitMessage: "",
              tokenBudgetMessage: "",
              userQuestionLimitMessage: "",
            },
            fallbackSystem: fallbackMaximum,
          }),
        }),
      ),
    ).toBe(null);
    expect(
      issueOf(
        start({
          messages: [{ role: "user", content: "" }],
          systemCacheSegments: null,
          systemVolatileTail: null,
          loop: loop({
            controlMessages: {
              callLimitMessage: "",
              tokenBudgetMessage: "",
              userQuestionLimitMessage: "",
            },
            fallbackSystem: `${fallbackMaximum}s`,
          }),
        }),
      ),
    ).toBe("loop");
    for (const fallbackSystem of [null, 1, false]) {
      expect(issueOf(start({ loop: loop({ fallbackSystem }) }))).toBe("loop");
    }
  });

  it("accepts the largest legacy-computable loop tuple and all M4 names", () => {
    expect(
      issueOf(
        start({
          tools: [...M4_READ_TOOL_NAMES],
          loop: loop({
            tokenBudget: 315_000,
            maxToolCalls: 25,
            maxUserQuestions: 8,
            contextWindow: 1_050_000,
            requestMaxOutputTokens: 4_294_967_295,
            language: "en",
          }),
        }),
      ),
    ).toBeNull();
  });

  it("counts loop text and injected IDs in the shared request total", () => {
    const emptyControlMessages = {
      callLimitMessage: "",
      tokenBudgetMessage: "",
      userQuestionLimitMessage: "",
    };
    const minimal = {
      messages: [{ role: "user", content: "" }],
      systemCacheSegments: null,
      systemVolatileTail: null,
    };
    expect(
      issueOf(
        start({
          ...minimal,
          loop: loop({
            controlMessages: emptyControlMessages,
            fallbackSystem: "f".repeat(8_000_000),
          }),
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          ...minimal,
          messages: [{ role: "user", content: "m" }],
          loop: loop({
            controlMessages: emptyControlMessages,
            fallbackSystem: "f".repeat(7_999_999),
          }),
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          ...minimal,
          messages: [{ role: "user", content: "m" }],
          loop: loop({
            controlMessages: emptyControlMessages,
            fallbackSystem: "f".repeat(8_000_000),
          }),
        }),
      ),
    ).toBe("text-too-long");

    const exactIds = Array.from({ length: 40_000 }, (_, index) =>
      `id-${index}`.padEnd(200, "x"),
    );
    expect(
      issueOf(
        start({
          ...minimal,
          fullyInjectedIds: exactIds,
          loop: loop({
            controlMessages: emptyControlMessages,
            fallbackSystem: "",
          }),
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          ...minimal,
          fullyInjectedIds: [...exactIds, "x"],
          loop: loop({
            controlMessages: emptyControlMessages,
            fallbackSystem: "",
          }),
        }),
      ),
    ).toBe("text-too-long");
  });

  it("requires a trimmed, bounded, non-empty chatSessionId (an unsettled session is invalid)", () => {
    for (const chatSessionId of [
      "",
      " ",
      " s",
      "s ",
      null,
      undefined,
      7,
      "s".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX + 1),
    ]) {
      expect(issueOf(start({ chatSessionId })), String(chatSessionId)).toBe(
        "chat-session-id",
      );
    }
    expect(
      issueOf(
        start({ chatSessionId: "s".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX) }),
      ),
    ).toBeNull();
  });

  it("requires the renderer recorder session for Native write attribution", () => {
    for (const writerSessionId of [
      "",
      " writer",
      "writer ",
      "w".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX + 1),
    ]) {
      expect(issueOf(start({ writerSessionId }))).toBe("writer-session-id");
    }
  });

  it("accepts messages of text only", () => {
    expect(issueOf(start({ messages: [] }))).toBe("messages");
    expect(issueOf(start({ messages: "x" }))).toBe("messages");
    // A hole is not a message.
    const sparseMessages: unknown[] = [];
    sparseMessages[1] = { role: "user", content: "a" };
    expect(issueOf(start({ messages: sparseMessages }))).toBe("messages");
    for (const message of [
      // tool calls, thinking blocks and tool results are not on this wire
      { role: "assistant", content: "a", toolUses: [] },
      { role: "assistant", content: "a", thinkingBlocks: [] },
      { role: "tool_result", toolUseId: "t", content: "a" },
      // a non-text content (an image, a block list, a number)
      { role: "user", content: [{ type: "image", url: "https://x" }] },
      { role: "user", content: { type: "text", text: "a" } },
      { role: "user", content: 1 },
      { role: "user", content: null },
      // an unknown role, a missing field, a non-object
      { role: "developer", content: "a" },
      { role: "user" },
      { content: "a" },
      "user: a",
      null,
    ]) {
      const issue = issueOf(start({ messages: [message] }));
      expect(
        issue === "message" || issue === "unknown-key",
        JSON.stringify(message),
      ).toBe(true);
    }
  });

  it("bounds the number of messages and the text", () => {
    const one = { role: "user", content: "a" };
    expect(
      issueOf(
        start({
          messages: Array.from(
            { length: MASTRA_AGENT_TURN_MESSAGES_MAX },
            () => one,
          ),
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          messages: Array.from(
            { length: MASTRA_AGENT_TURN_MESSAGES_MAX + 1 },
            () => one,
          ),
        }),
      ),
    ).toBe("messages");
    expect(
      issueOf(
        start({
          messages: [
            {
              role: "user",
              content: "x".repeat(MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX),
            },
          ],
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        start({
          messages: [
            {
              role: "user",
              content: "x".repeat(MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX + 1),
            },
          ],
        }),
      ),
    ).toBe("text-too-long");
    // The total, from messages that are each within the bound.
    const chunk = "x".repeat(MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX);
    const needed =
      Math.floor(MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX / chunk.length) + 1;
    expect(
      issueOf(
        start({
          messages: Array.from({ length: needed }, () => ({
            role: "user",
            content: chunk,
          })),
        }),
      ),
    ).toBe("text-too-long");
  });

  it("requires a route of a supported provider and no other key", () => {
    expect(issueOf(start({ route: null }))).toBe("route");
    expect(issueOf(start({ route: [] }))).toBe("route");
    const missing: Record<string, unknown> = route();
    delete missing.model;
    expect(issueOf(start({ route: missing }))).toBe("route");
    expect(issueOf(start({ route: route({ extra: 1 }) }))).toBe("unknown-key");
    for (const provider of [
      "unknown-provider",
      "cli",
      "",
      null,
      undefined,
      "Anthropic",
    ]) {
      expect(
        issueOf(start({ route: route({ provider }) })),
        String(provider),
      ).toBe("provider");
    }
  });

  it("checks the route's values", () => {
    for (const [key, value] of [
      ["model", 1],
      ["endpointId", {}],
      ["apiVariant", []],
      ["effort", 1],
      ["reasoningEnabled", "yes"],
      ["reasoningEffort", false],
      ["thinking", "x"],
      ["thinking", [1]],
      ["webSearch", 1],
      ["requestMaxOutputTokens", 0],
      ["requestMaxOutputTokens", 1.5],
      ["requestMaxOutputTokens", 4_294_967_296],
      ["requestMaxOutputTokens", "10"],
      ["resolvedToolProtocol", "mcp"],
      ["model", "m".repeat(2_001)],
    ] as const) {
      expect(
        issueOf(start({ route: route({ [key]: value }) })),
        `${key}=${String(value)}`,
      ).toBe("route-value");
    }
  });

  it("requires the optional route output limit to match the loop limit", () => {
    expect(
      parseMastraAgentTurnStartRequest(
        start({ route: route({ requestMaxOutputTokens: 4096 }) }),
      ).ok,
    ).toBe(true);
    expect(
      parseMastraAgentTurnStartRequest(
        start({ route: route({ requestMaxOutputTokens: 4095 }) }),
      ),
    ).toMatchObject({ ok: false, issue: "route-value" });
  });

  it("bounds the route's JSON (depth, nodes, non-JSON values)", () => {
    let nested: Record<string, unknown> = { leaf: true };
    for (
      let depth = 0;
      depth < MASTRA_AGENT_TURN_ROUTE_JSON_DEPTH_MAX + 1;
      depth += 1
    ) {
      nested = { inner: nested };
    }
    expect(issueOf(start({ route: route({ thinking: nested }) }))).toBe(
      "route-value",
    );
    expect(
      issueOf(
        start({
          route: route({
            webSearch: { many: Array.from({ length: 600 }, (_, i) => i) },
          }),
        }),
      ),
    ).toBe("route-value");
    for (const bad of [
      { n: Number.NaN },
      { n: Infinity },
      { f: () => 1 },
      { d: new Date() },
      { u: undefined },
    ]) {
      expect(
        issueOf(start({ route: route({ thinking: bad }) })),
        JSON.stringify(bad),
      ).toBe("route-value");
    }
  });

  it("refuses both session-plan names as turn-start tools, so the renderer cannot request them (D63, D33 replaced)", () => {
    for (const name of ["get_session_plan", "update_session_plan"]) {
      expect(issueOf(start({ tools: [name] })), name).toBe("tools");
    }
  });

  it("読み・画面・書込み・調べ役の名前は重複なく指定できる", () => {
    expect(issueOf(start({ tools: [...M4_READ_TOOL_NAMES] }))).toBeNull();
    expect(issueOf(start({ tools: [...MASTRA_UI_TOOL_NAMES] }))).toBeNull();
    expect(
      issueOf(start({ tools: [...MASTRA_AGENT_WRITE_TOOL_NAMES] })),
    ).toBeNull();
    expect(MASTRA_AGENT_TURN_TOOLS_MAX).toBe(44);
    expect(
      issueOf(
        start({
          tools: [
            ...M4_READ_TOOL_NAMES,
            ...MASTRA_UI_TOOL_NAMES,
            ...MASTRA_AGENT_WRITE_TOOL_NAMES,
            "run_research",
          ],
          loop: loop({
            research: { instructions: "read", limitMessage: "limit" },
          }),
        }),
      ),
    ).toBeNull();
    expect(issueOf(start({ tools: ["get_scene"] }))).toBeNull();
    expect(issueOf(start({ tools: ["not_a_tool"] }))).toBe("tools");
    expect(issueOf(start({ tools: ["get_scene", "get_scene"] }))).toBe("tools");
    expect(issueOf(start({ tools: null }))).toBe("tools");
    expect(issueOf(start({ tools: {} }))).toBe("tools");
    expect(issueOf(start({ tools: undefined }))).toBe("tools");
    expect(
      issueOf(start({ tools: [...MASTRA_UI_TOOL_NAMES, "ask_user"] })),
    ).toBe("tools");
    // An array with an extra enumerable property is not wire data.
    const tools = Object.assign(["get_scene"], { extra: "search_codex" });
    expect(issueOf(start({ tools }))).toBe("tools");
  });

  it("checks the cache segments and the volatile tail", () => {
    expect(issueOf(start({ systemCacheSegments: "a" }))).toBe("segments");
    expect(issueOf(start({ systemCacheSegments: [1] }))).toBe("segments");
    expect(
      issueOf(
        start({
          systemCacheSegments: Array.from(
            { length: MASTRA_AGENT_TURN_SEGMENTS_MAX + 1 },
            () => "a",
          ),
        }),
      ),
    ).toBe("segments");
    expect(issueOf(start({ systemVolatileTail: 1 }))).toBe("volatile-tail");
    expect(
      issueOf(
        start({
          systemVolatileTail: "t".repeat(
            MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX + 1,
          ),
        }),
      ),
    ).toBe("volatile-tail");
  });

  it("counts the cache segments and the volatile tail toward the total text", () => {
    const emptyLoop = loop({
      controlMessages: {
        callLimitMessage: "",
        tokenBudgetMessage: "",
        userQuestionLimitMessage: "",
      },
      fallbackSystem: "",
    });
    const chunk = "x".repeat(MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX);
    const full = Math.floor(
      MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX / chunk.length,
    );
    const messages = Array.from({ length: full }, () => ({
      role: "user",
      content: chunk,
    }));
    const rest = MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX - full * chunk.length;
    // Exactly at the total: accepted.
    expect(
      issueOf(
        start({
          messages,
          systemCacheSegments: ["y".repeat(rest)],
          systemVolatileTail: null,
          loop: emptyLoop,
        }),
      ),
    ).toBeNull();
    // One unit over, in the segments or in the tail.
    expect(
      issueOf(
        start({
          messages,
          systemCacheSegments: ["y".repeat(rest + 1)],
          systemVolatileTail: null,
          loop: emptyLoop,
        }),
      ),
    ).toBe("text-too-long");
    expect(
      issueOf(
        start({
          messages,
          systemCacheSegments: null,
          systemVolatileTail: "y".repeat(rest + 1),
          loop: emptyLoop,
        }),
      ),
    ).toBe("text-too-long");
    expect(
      issueOf(
        start({
          messages,
          systemCacheSegments: ["y".repeat(rest)],
          systemVolatileTail: "z",
          loop: emptyLoop,
        }),
      ),
    ).toBe("text-too-long");
  });

  it("tells whether a request's own keys include one that is Main's", () => {
    expect(hasMastraAgentTurnForbiddenKey(start())).toBe(false);
    for (const key of MASTRA_AGENT_TURN_FORBIDDEN_KEYS) {
      expect(hasMastraAgentTurnForbiddenKey({ ...start(), [key]: 1 })).toBe(
        true,
      );
    }
    // A non-enumerable key (Main's own sidecar) is not the renderer's.
    const sidecar = { ...start() };
    Object.defineProperty(sidecar, "callerIdentity", {
      value: {},
      enumerable: false,
    });
    expect(hasMastraAgentTurnForbiddenKey(sidecar)).toBe(false);
    expect(hasMastraAgentTurnForbiddenKey(null)).toBe(false);
  });

  it("never echoes a value of the request in its issue", () => {
    const secret = "sk-SECRET-VALUE-0123456789";
    for (const request of [
      start({ turnId: secret }),
      start({ chatSessionId: ` ${secret}` }),
      start({ projectId: ` ${secret}` }),
      start({ currentSceneId: ` ${secret}` }),
      start({ chatMessageId: `${secret}\u0085` }),
      start({ messages: [{ role: secret, content: secret }] }),
      start({ route: route({ provider: secret }) }),
      { ...start(), [secret]: secret },
    ]) {
      const parsed = parseMastraAgentTurnStartRequest(request);
      expect(parsed.ok).toBe(false);
      expect(JSON.stringify(parsed)).not.toContain("SECRET");
    }
  });
});

describe("parseMastraAgentTurnCancelRequest", () => {
  it("表示の通知には真偽値だけを受け付け、停止と混同しない", () => {
    for (const sessionVisible of [false, true]) {
      const value = { turnId: TURN_ID, sessionVisible };
      expect(parseMastraAgentTurnCancelRequest(value)).toEqual({
        ok: true,
        value,
      });
      expect(parseMastraAgentTurnCancelRequest({ ...value, extra: 1 }).ok).toBe(
        false,
      );
    }
    for (const sessionVisible of [undefined, null, 1, "false"]) {
      expect(
        parseMastraAgentTurnCancelRequest({ turnId: TURN_ID, sessionVisible })
          .ok,
      ).toBe(false);
    }
  });

  it("accepts exactly a UUID turnId", () => {
    const request = { turnId: TURN_ID };
    const parsed = parseMastraAgentTurnCancelRequest(request);
    expect(parsed.ok && parsed.value).toBe(request);
  });

  it("refuses every other shape", () => {
    expect(parseMastraAgentTurnCancelRequest({})).toEqual({
      ok: false,
      issue: "missing-key",
    });
    expect(parseMastraAgentTurnCancelRequest({ turnId: "x" })).toEqual({
      ok: false,
      issue: "turn-id",
    });
    expect(
      parseMastraAgentTurnCancelRequest({ turnId: TURN_ID, extra: 1 }),
    ).toEqual({
      ok: false,
      issue: "unknown-key",
    });
    expect(
      parseMastraAgentTurnCancelRequest({ turnId: TURN_ID, executionId: "e" }),
    ).toEqual({
      ok: false,
      issue: "forbidden-key",
    });
    expect(parseMastraAgentTurnCancelRequest(null)).toEqual({
      ok: false,
      issue: "not-object",
    });
  });
});

describe("MP-5 UI question and answer wire", () => {
  it("accepts the closed tool names with their exact argument schemas", () => {
    const args: Record<string, unknown> = {
      ask_user: { questions: [{ question: "Pick", kind: "text" }] },
      run_app_command: { command: "focusScenes" },
      apply_layout_preset: { preset: "builtin:plan" },
      propose_setting_change: { key: "editor.fontSize", value: "16" },
      get_ui_state: {},
      get_app_help_index: { query: "layout", kind: "topic" },
      get_app_help: { id: "topic:layout.presets" },
    };
    for (const toolName of MASTRA_UI_TOOL_NAMES) {
      const parsed = parseMastraAgentTurnQuestionPayload(
        question({ toolName, args: args[toolName] }),
      );
      expect(parsed.ok, toolName).toBe(true);
    }
  });

  it("rejects unknown names, extra fields, wrong types and out-of-bound values", () => {
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({ toolName: "propose_scene_body" }),
      ),
    ).toEqual({ ok: false, issue: "args" });
    expect(
      parseMastraAgentTurnQuestionPayload(question({ approved: true })),
    ).toEqual({ ok: false, issue: "unknown-key" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          args: { command: "focusScenes", extra: true },
          toolName: "run_app_command",
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({ args: { query: 7 }, toolName: "get_app_help_index" }),
      ),
    ).toEqual({ ok: false, issue: "args" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          args: { query: "q".repeat(201) },
          toolName: "get_app_help_index",
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "ask_user",
          args: {
            questions: [
              {
                question: "Pick",
                kind: "single",
                options: ["a"],
                approved: true,
              },
            ],
          },
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "ask_user",
          args: {
            questions: [
              {
                question: "q".repeat(
                  MASTRA_AGENT_TURN_QUESTION_TEXT_UTF16_MAX + 1,
                ),
                kind: "text",
              },
            ],
          },
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "ask_user",
          args: {
            questions: Array.from(
              { length: MASTRA_AGENT_TURN_QUESTION_ARRAY_MAX + 1 },
              () => ({
                question: "q",
                kind: "text",
              }),
            ),
          },
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "ask_user",
          args: {
            questions: [
              {
                question: "Pick",
                kind: "single",
                options: Array.from(
                  { length: MASTRA_AGENT_TURN_QUESTION_OPTIONS_MAX + 1 },
                  () => "a",
                ),
              },
            ],
          },
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
  });

  it("返答の行の依頼は、出典を使う 2 つの道具の名前だけを受け付ける", () => {
    const parse = (args: unknown, extra: Record<string, unknown> = {}) =>
      parseMastraAgentTurnQuestionPayload(
        question({ toolName: RESERVE_REPLY_ROW, args, ...extra }),
      );
    for (const tool of SOURCE_CHAT_MESSAGE_TOOLS)
      expect(parse({ tool })).toMatchObject({ ok: true });
    for (const args of [
      {},
      { tool: "update_event" },
      { tool: null },
      { tool: "create_snippet", content: "本文" },
    ])
      expect(parse(args)).toEqual({ ok: false, issue: "args" });
    expect(
      parse({ tool: "create_snippet" }, { authorization: {} }),
    ).toMatchObject({ ok: false });
    // AI に見せる道具には含めない。
    expect(MASTRA_UI_TOOL_NAMES).not.toContain(RESERVE_REPLY_ROW);
    expect(MASTRA_AGENT_WRITE_TOOL_NAMES).not.toContain(RESERVE_REPLY_ROW);
  });

  it("付箋の控えの依頼は、出来事の ID だけを受け付ける", () => {
    const parse = (args: unknown, extra: Record<string, unknown> = {}) =>
      parseMastraAgentTurnQuestionPayload(
        question({ toolName: HOLD_EVENT_STICKIES, args, ...extra }),
      );
    expect(parse({ eventId: "event-1" })).toMatchObject({ ok: true });
    for (const args of [
      {},
      { eventId: "" },
      { eventId: " event-1" },
      { eventId: 1 },
      { eventId: "event-1", note: "本文" },
    ])
      expect(parse(args)).toEqual({ ok: false, issue: "args" });
    expect(parse({ eventId: "event-1" }, { authorization: {} })).toMatchObject({
      ok: false,
    });
    // AI に見せる道具には含めない。
    expect(MASTRA_UI_TOOL_NAMES).not.toContain(HOLD_EVENT_STICKIES);
    expect(MASTRA_AGENT_WRITE_TOOL_NAMES).not.toContain(HOLD_EVENT_STICKIES);
  });

  it.each([
    ["返答の行", RESERVE_REPLY_ROW],
    ["付箋の控え", HOLD_EVENT_STICKIES],
  ])("%sの返事は、成功か失敗の文だけを持つ", (_, name) => {
    const parse = (fields: Record<string, unknown>) =>
      parseMastraAgentTurnAnswerRequest({
        requestId: REQUEST_ID,
        result: {
          toolCallId: "call-1",
          name,
          content: null,
          summary: "",
          tokensUsed: 0,
          ...fields,
        },
      }).ok;
    expect(parse({})).toBe(true);
    expect(parse({ error: "row failed" })).toBe(true);
    expect(parse({ content: {} })).toBe(false);
    expect(parse({ undoId: "undo" })).toBe(false);
  });

  it("carries a Main grant for tree and staged scene-body questions", () => {
    const authorization = {
      capability: "cap-1",
      executionId: "execution-1",
      chatMessageId: "message-1",
      mainOwnedProvenanceId: "provenance-1",
    };
    for (const [toolName, args] of [
      ["apply_ai_tree_plan", { kind: "scaffold", ops: [{ op: "create" }] }],
      ["propose_scene_body", { sceneId: "scene-1", text: "Proposal" }],
    ] as const) {
      expect(
        parseMastraAgentTurnQuestionPayload(
          question({ toolName, args, authorization }),
        ).ok,
      ).toBe(true);
    }
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "propose_scene_body",
          args: { sceneId: "scene-1", text: "Proposal" },
          authorization: { ...authorization, extra: true },
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
  });

  it("limits apply_ai_tree_plan argument keys and values to 16,384 UTF-16 units in total", () => {
    const parse = (title: string) =>
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "apply_ai_tree_plan",
          args: { kind: "scaffold", ops: [{ op: "create", title }] },
          authorization: {
            capability: "cap-1",
            executionId: "execution-1",
            chatMessageId: "message-1",
            mainOwnedProvenanceId: "provenance-1",
          },
        }),
      );
    const fixedText = ["kind", "scaffold", "ops", "op", "create", "title"].join(
      "",
    );
    const title = "x".repeat(16_384 - fixedText.length);
    expect(parse(title).ok).toBe(true);
    expect(parse(`${title}x`)).toEqual({ ok: false, issue: "args" });
  });

  it("allows 60,000 UTF-16 units of body text and reports a body-specific overflow", () => {
    const parseBody = (text: string) =>
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "propose_scene_body",
          args: {
            sceneId: "s".repeat(MASTRA_AGENT_TURN_QUESTION_FIELD_UTF16_MAX),
            text,
            mode: "append",
          },
          authorization: {
            capability: "cap-1",
            executionId: "execution-1",
            chatMessageId: "message-1",
            mainOwnedProvenanceId: "provenance-1",
          },
        }),
      );

    const body = '日🌸\n\\"'.repeat(10_000);
    expect(body).toHaveLength(60_000);
    expect(parseBody(body).ok).toBe(true);
    expect(MASTRA_AGENT_TURN_PROPOSE_BODY_TEXT_UTF16_MAX).toBe(60_000);
    expect(parseBody(`${body}あ`)).toEqual({
      ok: false,
      issue: "body-too-long",
    });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "ask_user",
          args: { questions: [{ question: "x".repeat(16_385), kind: "text" }] },
        }),
      ),
    ).toEqual({ ok: false, issue: "args" });
  });

  it("rejects a scene-body question whose mode is not append or insert", () => {
    const parse = (mode: string) =>
      parseMastraAgentTurnQuestionPayload(
        question({
          toolName: "propose_scene_body",
          args: { sceneId: "scene-1", text: "Proposal", mode },
          authorization: {
            capability: "cap-1",
            executionId: "execution-1",
            chatMessageId: "message-1",
            mainOwnedProvenanceId: "provenance-1",
          },
        }),
      );
    expect(parse("replace")).toEqual({ ok: false, issue: "args" });
    expect(parse("append").ok).toBe(true);
    expect(parse("insert").ok).toBe(true);
  });

  it("bounds the absolute deadline to the tool's approved wait", () => {
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          deadlineAt:
            Date.now() + MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS + 60_000,
        }),
      ),
    ).toEqual({ ok: false, issue: "deadline" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({
          deadlineAt:
            Date.now() + MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS + 60_000,
        }),
      ),
    ).toEqual({ ok: false, issue: "deadline" });
    expect(
      parseMastraAgentTurnQuestionPayload(
        question({ deadlineAt: Number.MAX_SAFE_INTEGER }),
      ),
    ).toEqual({ ok: false, issue: "deadline" });
  });

  it("accepts only a bounded result or authority refusal in an answer", () => {
    const result = questionResult();
    expect(parseMastraAgentTurnAnswerRequest(result)).toEqual({
      ok: true,
      value: result,
    });
    const refusal = { requestId: REQUEST_ID, refusal: "authority-revoked" };
    expect(parseMastraAgentTurnAnswerRequest(refusal)).toEqual({
      ok: true,
      value: refusal,
    });
    expect(
      parseMastraAgentTurnAnswerRequest({ ...result, approved: true }),
    ).toEqual({ ok: false, issue: "unknown-key" });
    expect(
      parseMastraAgentTurnAnswerRequest({
        ...result,
        resumeData: { approved: true },
      }),
    ).toEqual({ ok: false, issue: "unknown-key" });
    expect(
      parseMastraAgentTurnAnswerRequest({
        requestId: REQUEST_ID,
        result: { ...result.result, result: "extra" },
      }),
    ).toEqual({ ok: false, issue: "result" });
    expect(
      parseMastraAgentTurnAnswerRequest({
        requestId: REQUEST_ID,
        result: {
          ...result.result,
          content: "x".repeat(MASTRA_AGENT_TURN_ANSWER_CONTENT_UTF16_MAX + 1),
        },
      }),
    ).toEqual({ ok: false, issue: "result" });
    expect(
      parseMastraAgentTurnAnswerResult({
        status: "refused",
        reason: "no-pending",
      }),
    ).toEqual({
      status: "refused",
      reason: "no-pending",
    });
    expect(
      parseMastraAgentTurnAnswerResult({
        status: "accepted",
        requestId: REQUEST_ID,
        approved: true,
      }),
    ).toBeNull();
    expect(MASTRA_AGENT_TURN_ANSWER_COMMAND).toBe("mastra_agent_turn_answer");
  });
});

describe("the results", () => {
  it("上限の拒否は開始応答だけで受け取る", () => {
    const refused = { status: "refused", command: "start", reason: "capacity" };
    expect(parseMastraAgentTurnStartResult(refused)).toBe(refused);
    expect(
      parseMastraAgentTurnCancelResult({ ...refused, command: "cancel" }),
    ).toBeNull();
  });

  it("accepts a refusal for each reason and the completed value", () => {
    for (const reason of MASTRA_AGENT_TURN_REFUSAL_REASONS) {
      const refused = { status: "refused", command: "start", reason };
      expect(parseMastraAgentTurnStartResult(refused)).toBe(refused);
      const cancelRefused = { status: "refused", command: "cancel", reason };
      expect(parseMastraAgentTurnCancelResult(cancelRefused)).toBe(
        cancelRefused,
      );
    }
    const completed = {
      status: "completed",
      turnId: TURN_ID,
      executionId: "e-1",
      response: { blocks: [], stopReason: "end_turn" },
    };
    expect(parseMastraAgentTurnStartResult(completed)).toBe(completed);
    for (const memorySaved of [false, true]) {
      const result = { ...completed, memorySaved };
      expect(parseMastraAgentTurnStartResult(result)).toBe(result);
    }
    expect(
      parseMastraAgentTurnStartResult({ ...completed, memorySaved: 1 }),
    ).toBeNull();
    const completedWithLoop = { ...completed, loopResult: loopResult() };
    expect(parseMastraAgentTurnStartResult(completedWithLoop)).toBe(
      completedWithLoop,
    );
    const overflow = {
      status: "context-window-exceeded",
      turnId: TURN_ID,
      usage: {
        ...PROGRESS_USAGE,
        contextWindow: 9,
        remainingTokens: -3,
        overflowTokens: 3,
      },
      overflowTokens: 3,
    };
    expect(parseMastraAgentTurnStartResult(overflow)).toBe(overflow);
    const ok = { status: "ok", turnId: TURN_ID, found: false };
    expect(parseMastraAgentTurnCancelResult(ok)).toBe(ok);
  });

  it("refuses an answer that is not of the route (drift in either direction)", () => {
    for (const value of [
      null,
      "x",
      {},
      { status: "refused", command: "cancel", reason: "busy" },
      { status: "refused", command: "start", reason: "nope" },
      { status: "refused", command: "start", reason: "busy", extra: 1 },
      { status: "completed", turnId: TURN_ID, executionId: "e", response: [] },
      { status: "completed", turnId: "t", executionId: "e", response: {} },
      { status: "completed", turnId: TURN_ID, executionId: "", response: {} },
      {
        status: "completed",
        turnId: TURN_ID,
        executionId: "e",
        response: {},
        extra: 1,
      },
      {
        status: "completed",
        turnId: TURN_ID,
        executionId: "e",
        response: {},
        loopResult: { ...loopResult(), extra: 1 },
      },
      {
        status: "context-window-exceeded",
        turnId: TURN_ID,
        usage: {
          ...PROGRESS_USAGE,
          contextWindow: 9,
          remainingTokens: -3,
          overflowTokens: 3,
        },
        overflowTokens: 2,
      },
      {
        status: "context-window-exceeded",
        turnId: "bad-id",
        usage: {
          ...PROGRESS_USAGE,
          contextWindow: 9,
          remainingTokens: -3,
          overflowTokens: 3,
        },
        overflowTokens: 3,
      },
    ]) {
      expect(
        parseMastraAgentTurnStartResult(value),
        JSON.stringify(value),
      ).toBeNull();
    }
    for (const value of [
      { status: "ok", turnId: TURN_ID },
      { status: "ok", turnId: "t", found: true },
      { status: "ok", turnId: TURN_ID, found: 1 },
      { status: "refused", command: "start", reason: "busy" },
      { status: "cancelled", turnId: TURN_ID, found: true },
    ]) {
      expect(
        parseMastraAgentTurnCancelResult(value),
        JSON.stringify(value),
      ).toBeNull();
    }
  });
});

describe("parseMastraAgentTurnLoopResult", () => {
  it("accepts the exact loop result and every legacy stop reason", () => {
    const result = loopResult();
    expect(parseMastraAgentTurnLoopResult(result)).toBe(result);
    for (const stoppedReason of MASTRA_AGENT_TURN_STOPPED_REASONS) {
      expect(
        parseMastraAgentTurnLoopResult(loopResult({ stoppedReason })),
      ).not.toBeNull();
    }
  });

  it("requires every field and rejects drift in the result shape", () => {
    for (const key of [
      "finalText",
      "toolCallRecords",
      "stoppedReason",
      "usage",
      "citations",
      "finalThinkingBlocks",
    ]) {
      const result: Record<string, unknown> = loopResult();
      delete result[key];
      expect(parseMastraAgentTurnLoopResult(result), key).toBeNull();
    }
    expect(parseMastraAgentTurnLoopResult(loopResult({ extra: 1 }))).toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(loopResult({ finalText: 1 })),
    ).toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({ finalText: "x".repeat(8_000_000) }),
      ),
    ).toBeNull();
    expect(parseMastraAgentTurnLoopResult(null)).toBeNull();
    expect(parseMastraAgentTurnLoopResult([])).toBeNull();
    const polluted = JSON.parse('{"__proto__":{"x":1}}') as object;
    expect(
      parseMastraAgentTurnLoopResult({ ...loopResult(), ...polluted }),
    ).toBeNull();
  });

  it("checks record fields, citations, and thinking blocks", () => {
    for (const toolCallRecords of [
      null,
      {},
      [null],
      [{}],
      [{ name: "x", constructor: {} }],
    ]) {
      expect(
        parseMastraAgentTurnLoopResult(loopResult({ toolCallRecords })),
      ).toBeNull();
    }
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          toolCallRecords: [
            {
              name: "x",
              params: {},
              resultSummary: "done",
              tokensUsed: -1,
            },
          ],
        }),
      ),
    ).toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(loopResult({ citations: [null] })),
    ).toBeNull();
    const pollutedCitation = JSON.parse('{"constructor":"x"}') as object;
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({ citations: [pollutedCitation] }),
      ),
    ).toBeNull();
    for (const finalThinkingBlocks of [
      null,
      [{}],
      [{ thinking: "text", signature: "" }],
      [{ thinking: "text", signature: "sig", extra: true }],
      [{ thinking: 1, signature: "sig" }],
    ]) {
      expect(
        parseMastraAgentTurnLoopResult(loopResult({ finalThinkingBlocks })),
      ).toBeNull();
    }
  });

  it("accepts array maxima and refuses one extra item", () => {
    expect(MASTRA_AGENT_TURN_LOOP_RESULT_ARRAY_MAX).toBe(65_536);
    const record = {
      name: "get_scene",
      params: {},
      resultSummary: "done",
      tokensUsed: 0,
    };
    const records = Array.from({ length: 65_536 }, () => record);
    expect(
      parseMastraAgentTurnLoopResult(loopResult({ toolCallRecords: records })),
    ).not.toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({ toolCallRecords: [...records, record] }),
      ),
    ).toBeNull();

    const citation = { url: "https://example.test/source" };
    const citations = Array.from({ length: 65_536 }, () => citation);
    expect(
      parseMastraAgentTurnLoopResult(loopResult({ citations })),
    ).not.toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({ citations: [...citations, citation] }),
      ),
    ).toBeNull();

    const thinkingBlock = { thinking: "", signature: "sig" };
    const finalThinkingBlocks = Array.from(
      { length: 65_536 },
      () => thinkingBlock,
    );
    expect(
      parseMastraAgentTurnLoopResult(loopResult({ finalThinkingBlocks })),
    ).not.toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          finalThinkingBlocks: [...finalThinkingBlocks, thinkingBlock],
        }),
      ),
    ).toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          toolCallRecords: records,
          citations,
          finalThinkingBlocks,
        }),
      ),
    ).not.toBeNull();
  });

  it("bounds aggregate strings, JSON nodes, and recursive depth", () => {
    expect(MASTRA_AGENT_TURN_LOOP_RESULT_JSON_NODES_MAX).toBe(1_000_000);
    expect(MASTRA_AGENT_TURN_LOOP_RESULT_JSON_DEPTH_MAX).toBe(64);
    const exactText = "x".repeat(8_000_000 - 116);
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          toolCallRecords: [],
          citations: [{ s: exactText }],
          finalThinkingBlocks: [],
        }),
      ),
    ).not.toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          toolCallRecords: [],
          citations: [{ s: `${exactText}x` }],
          finalThinkingBlocks: [],
        }),
      ),
    ).toBeNull();

    const nodeParams = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [String(index), null]),
      );
    const nodeRecord = {
      name: "n",
      params: nodeParams(999_984),
      resultSummary: "",
      tokensUsed: 0,
    };
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          toolCallRecords: [nodeRecord],
          citations: [],
          finalThinkingBlocks: [],
        }),
      ),
    ).not.toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          toolCallRecords: [{ ...nodeRecord, params: nodeParams(999_985) }],
          citations: [],
          finalThinkingBlocks: [],
        }),
      ),
    ).toBeNull();

    const nested = (levels: number) => {
      let value: unknown = "leaf";
      for (let index = 0; index < levels; index += 1) value = { child: value };
      return value;
    };
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({ citations: [{ child: nested(61) }] }),
      ),
    ).not.toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({ citations: [{ child: nested(62) }] }),
      ),
    ).toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({ citations: [{ child: nested(100_000) }] }),
      ),
    ).toBeNull();
  }, 15_000);

  it("requires nonnegative finite usage and retains legacy unknowns as null", () => {
    expect(parseMastraAgentTurnLoopResult(loopResult())).not.toBeNull();
    for (const key of ["totalTokens", "tokensIn", "tokensOut", "cost"]) {
      for (const value of [-1, NaN, Infinity, "1", true]) {
        const usage = {
          totalTokens: 3,
          tokensIn: null,
          tokensOut: null,
          cost: null,
          [key]: value,
        };
        expect(
          parseMastraAgentTurnLoopResult(loopResult({ usage })),
          `${key}:${value}`,
        ).toBeNull();
      }
      expect(
        parseMastraAgentTurnLoopResult(
          loopResult({
            usage: {
              totalTokens: 3,
              tokensIn: null,
              tokensOut: null,
              cost: null,
              [key]: Number.MAX_VALUE,
            },
          }),
        ),
      ).not.toBeNull();
    }
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          usage: { totalTokens: 0, tokensIn: 0, tokensOut: 0, cost: 0 },
        }),
      ),
    ).not.toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(
        loopResult({
          usage: {
            totalTokens: 0,
            tokensIn: null,
            tokensOut: null,
            cost: null,
            extra: 1,
          },
        }),
      ),
    ).toBeNull();
    expect(
      parseMastraAgentTurnLoopResult(loopResult({ stoppedReason: "nope" })),
    ).toBeNull();
  });
});

describe("parseMastraAgentTurnProgressPayload", () => {
  it("keeps the wire parser closed to reply text", () => {
    expect(
      parseMastraAgentTurnProgressPayload(
        progress({ kind: "response-text", text: "A" }),
      ),
    ).toEqual({ ok: false, issue: "progress-event" });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress({ kind: "stopped", reason: "user-stop" }),
      ).ok,
    ).toBe(true);
  });

  it("accepts bounded progress events without arbitrary text", () => {
    const events = [
      {
        kind: "send-accepted",
        sendIndex: 1,
        usage: PROGRESS_USAGE,
        cacheDowngradeReason: null,
      },
      {
        kind: "tool",
        phase: "started",
        toolCallId: "call-1",
        toolName: M4_READ_TOOL_NAMES[0],
        totalCalls: 0,
        maxCalls: 25,
        tokensUsed: 0,
        tokenBudget: 1000,
      },
      {
        kind: "context-overflow",
        usage: {
          ...PROGRESS_USAGE,
          reservedTotalTokens: 12,
          contextWindow: 9,
          remainingTokens: -3,
          overflowTokens: 3,
        },
        overflowTokens: 3,
        cacheDowngradeReason: null,
      },
      { kind: "stopped", reason: "user-stop" },
    ];
    for (const event of events) {
      expect(
        parseMastraAgentTurnProgressPayload(progress(event)),
        String(event.kind),
      ).toMatchObject({
        ok: true,
      });
    }
  });

  it("accepts only the closed history degradation fact", () => {
    const event = { kind: "memory-degraded", source: "history" };
    expect(parseMastraAgentTurnProgressPayload(progress(event))).toMatchObject({
      ok: true,
      value: { event },
    });
    for (const raw of [
      { ...event, text: "private" },
      { ...event, source: "private" },
      { kind: event.kind },
    ]) {
      expect(parseMastraAgentTurnProgressPayload(progress(raw))).toMatchObject({
        ok: false,
      });
    }
  });

  it("rejects unknown / missing keys and wrong types", () => {
    const stopped = { kind: "stopped", reason: "user-stop" };
    expect(
      parseMastraAgentTurnProgressPayload(progress(stopped, { extra: 1 })),
    ).toMatchObject({ ok: false, issue: "unknown-key" });
    expect(
      parseMastraAgentTurnProgressPayload({ turnId: TURN_ID, event: stopped }),
    ).toMatchObject({ ok: false, issue: "missing-key" });
    expect(
      parseMastraAgentTurnProgressPayload(progress({ ...stopped, reason: 1 })),
    ).toMatchObject({ ok: false, issue: "progress-event" });
  });

  it("enforces sequence, count and string bounds, including safe-integer edges", () => {
    const stopped = { kind: "stopped", reason: "user-stop" };
    expect(
      parseMastraAgentTurnProgressPayload(progress(stopped, { sequence: 0 })),
    ).toMatchObject({ ok: false, issue: "progress-sequence" });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress(stopped, { sequence: Number.MAX_SAFE_INTEGER + 1 }),
      ),
    ).toMatchObject({ ok: false, issue: "progress-sequence" });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress(stopped, { sequence: Number.MAX_SAFE_INTEGER }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress({
          kind: "send-accepted",
          sendIndex: MASTRA_AGENT_TURN_LOOP_NUMBER_MAX + 1,
          usage: PROGRESS_USAGE,
          cacheDowngradeReason: "budget",
        }),
      ),
    ).toMatchObject({ ok: false });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress({
          kind: "tool",
          phase: "finished",
          toolCallId: "c".repeat(MASTRA_AGENT_TURN_ID_UTF16_MAX + 1),
          toolName: M4_READ_TOOL_NAMES[0],
          totalCalls: 0,
          maxCalls: 1,
          tokensUsed: 0,
          tokenBudget: 1,
        }),
      ),
    ).toMatchObject({ ok: false });
    // 識別子だけの契約：自由な文字列（本文・秘密になりうる）は parser が拒否する。
    for (const bad of [
      "secret=abc",
      "a b",
      "line\nbreak",
      "日本語",
      "a/b",
      "a|b",
    ]) {
      expect(
        parseMastraAgentTurnProgressPayload(
          progress({
            kind: "tool",
            phase: "finished",
            toolCallId: bad,
            toolName: M4_READ_TOOL_NAMES[0],
            totalCalls: 0,
            maxCalls: 1,
            tokensUsed: 0,
            tokenBudget: 1,
          }),
        ),
      ).toMatchObject({ ok: false });
    }
    for (const good of ["call-1", "toolu_01A9bC", "call_abc.123:x"]) {
      expect(
        parseMastraAgentTurnProgressPayload(
          progress({
            kind: "tool",
            phase: "finished",
            toolCallId: good,
            toolName: M4_READ_TOOL_NAMES[0],
            totalCalls: 0,
            maxCalls: 1,
            tokensUsed: 0,
            tokenBudget: 1,
          }),
        ),
      ).toMatchObject({ ok: true });
    }
  });

  it("rejects prototype keys and inconsistent overflow usage", () => {
    const polluted = JSON.parse(
      `{"turnId":"${TURN_ID}","sequence":1,"event":{"kind":"stopped","reason":"user-stop","__proto__":{}}}`,
    );
    expect(parseMastraAgentTurnProgressPayload(polluted)).toMatchObject({
      ok: false,
      issue: "progress-event",
    });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress({
          kind: "context-overflow",
          usage: {
            ...PROGRESS_USAGE,
            reservedTotalTokens: 12,
            contextWindow: 9,
            remainingTokens: -3,
            overflowTokens: 3,
          },
          overflowTokens: 2,
          cacheDowngradeReason: null,
        }),
      ),
    ).toMatchObject({ ok: false, issue: "progress-event" });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress({
          kind: "context-overflow",
          usage: {
            ...PROGRESS_USAGE,
            reservedTotalTokens: 12,
            contextWindow: 9,
            remainingTokens: -3,
            overflowTokens: 3,
          },
          overflowTokens: 3,
          cacheDowngradeReason: "secret",
        }),
      ),
    ).toMatchObject({ ok: false, issue: "progress-event" });
    expect(
      parseMastraAgentTurnProgressPayload(
        progress({
          kind: "send-accepted",
          sendIndex: 1,
          usage: { ...PROGRESS_USAGE, inputTokens: 10 },
          cacheDowngradeReason: "too-many-blocks",
        }),
      ),
    ).toMatchObject({ ok: false, issue: "progress-event" });
  });
});

it("書込みと画面の道具に関係の分類操作を含めない", () => {
  expect(
    JSON.stringify([
      MASTRA_AGENT_WRITE_TOOL_NAMES,
      MASTRA_UI_TOOL_NAMES,
      createMastraWriteToolDefinitions(),
      createMastraUiToolDefinitions(),
    ]),
  ).not.toMatch(/relation[._-]categor/iu);
});
