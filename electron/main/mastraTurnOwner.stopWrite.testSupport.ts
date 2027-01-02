import { EventEmitter } from "node:events";
import { afterAll, beforeAll, expect, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  HOLD_EVENT_STICKIES,
  type MastraAgentTurnStartRequest,
  parseMastraAgentTurnStartResult,
  type MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";
import { screenAnswer } from "./mastraScreenRequest.testSupport.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import { deferred } from "../test-fixtures/deferred.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";
import {
  agentAuthorityRequestId,
  consumeAndBindAgentAuthorityCapability,
  issueAgentAuthorityCapabilitiesForSender,
} from "./ipc.js";
import {
  loadMastraForTest,
  type NetworkGuard,
} from "./mastra/agentModel.testSupport.js";
import {
  createMastraTurnOwner,
  type MastraTurnOwnerOptions,
} from "./mastraTurnOwner.js";

const sentEvents = vi.hoisted(() =>
  vi.fn<typeof import("./events.js").sendMainEventToWindow>(() => true),
);
export { sentEvents };
vi.mock("./events.js", async (original) => ({
  ...(await original<typeof import("./events.js")>()),
  sendMainEventToWindow: sentEvents,
}));

let guard: NetworkGuard;
beforeAll(async () => {
  ({ guard } = await loadMastraForTest());
}, 30_000);
afterAll(() => {
  guard.restore();
  expect(guard.external()).toEqual([]);
});

const turnId = "00000000-0000-4000-8000-00000000000a";
export const projectId = "test-project";
export const writes = [1, 2].map((i) => ({
  id: `write-${i}`,
  name: "create_foreshadow" as const,
  input: { title: `test-${i}` },
}));
export const records = writes.map(({ id, name, input }, i) => {
  const content = {
    entityId: id,
    undoJournalId: i === 0 ? "undo-first" : "undo-second",
  };
  return {
    name,
    params: input,
    content,
    undoId: content.undoJournalId,
    resultSummary: `${name} completed`,
    tokensUsed: JSON.stringify(content).length,
  };
});

export const agentEventCreateInput = {
  title: "A",
  startTime: 1,
  startGranularity: "day",
};

interface FixtureCall {
  id: string;
  name: MastraAgentTurnStartRequest["tools"][number];
  input: unknown;
}

/** `calls` は応答ごとの道具の呼び出し。配列の要素は 1 つの応答に並べる。 */
export function fixture(
  calls: (FixtureCall | readonly FixtureCall[])[] = writes,
  secondText = "",
  overrides: Partial<
    Pick<
      MastraTurnOwnerOptions,
      | "memoryOwner"
      | "memoryRunRecorder"
      | "runRecording"
      | "loadReadBindings"
      | "log"
      | "loadRuntime"
      | "loadReadBindings"
      | "approval"
      | "sendQuestion"
    >
  > = {},
  backendOverrides: Partial<
    Pick<
      NapiBackendLike,
      "authorMemorySettingsGet" | "agentCodexCreate" | "agentSnippetCreate"
    >
  > = {},
) {
  const callerIdentity: MainIssuedCallerIdentity = {
    profileId: "profile",
    callerId: "caller",
    callerEpoch: 1,
    senderId: 7,
    workspaceId: "/fixture",
    sessionId: "session",
  };
  const context = {
    sender: Object.assign(new EventEmitter(), {
      id: 7,
      isDestroyed: (): boolean => false,
    }),
    win: Object.assign(new EventEmitter(), {
      id: 70,
      webContents: {},
      isDestroyed: (): boolean => false,
    }),
    callerIdentity,
  };
  let sends = 0;
  let written = 0;
  const writer = vi.fn(async () => JSON.stringify(records[written++]!.content));
  const delivery = deferred<MastraAgentTurnQuestionPayload>();
  const sendWriteCompleted = vi.fn(() => true);
  const policyRow = (knowledgeWrite: boolean) =>
    JSON.stringify({
      __grimodexDbResultKind: "read",
      rows: [
        {
          ai_policy: JSON.stringify({
            preset: "full",
            toggles: {
              chat: true,
              bodyWrite: true,
              structureWrite: true,
              knowledgeWrite,
              analysis: true,
            },
          }),
        },
      ],
    });
  const backend = {
    aiAuditAppendBatch: async () => "{}",
    getAiSettings: async () => '{"provider":"anthropic"}',
    ...backendOverrides,
    // 承認の前の読みは、参照先（親・直前の場面）が木に実在することを要する。
    dbExecute: async (sql: string, params?: unknown[]) => {
      if (/FROM tree_nodes/.test(sql)) {
        return JSON.stringify({
          __grimodexDbResultKind: "read",
          rows: (params ?? [])
            .filter(
              (id): id is string => typeof id === "string" && id !== projectId,
            )
            .map((id) => ({ id, version: 1, title: id, parent_id: null })),
        });
      }
      return policyRow(true);
    },
    abortChatStream: async () => true,
    sendAgentMessage: async () => {
      const blocks = [calls[sends++] ?? []].flat();
      return JSON.stringify(
        blocks.length
          ? {
              blocks: [
                ...(sends === 2 && secondText
                  ? [{ type: "text", content: secondText }]
                  : []),
                ...blocks.map((call) => ({ type: "tool_use", ...call })),
              ],
              stopReason: "tool_use",
            }
          : {
              blocks: [{ type: "text", content: "done" }],
              stopReason: "end_turn",
            },
      );
    },
    agentForeshadowCreate: writer,
    agentEventCreate: writer,
  } as unknown as NapiBackendLike;
  const issueWriteCapabilities = vi.fn<
    NonNullable<MastraTurnOwnerOptions["issueWriteCapabilities"]>
  >((sender, args, response, backend, identity, defer) =>
    issueAgentAuthorityCapabilitiesForSender(
      sender,
      { ...args },
      response,
      backend,
      identity as Parameters<
        typeof issueAgentAuthorityCapabilitiesForSender
      >[4],
      defer,
      { issuer: "mastra" },
    ),
  );
  const profile = {
    restricted: false,
    unavailable: false,
    activating: false,
    isIssuedCallerIdentity: (identity: unknown) =>
      identity === context.callerIdentity,
  };
  const bindWriteCapability = vi.fn(consumeAndBindAgentAuthorityCapability);
  const owner = createMastraTurnOwner({
    open: true,
    backend,
    appVersion: "test",
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "dummy" },
    profile,
    loadRuntime: () => import("./mastra/agentRuntime.js"),
    ...overrides,
    issueWriteCapabilities,
    agentAuthorityRequestId,
    bindWriteCapability,
    sendWriteCompleted,
    sendQuestion: (sender, question) => {
      // 付箋の控えは、試験が自分で答える時のほかは、すぐに済ませる。
      if (
        question.toolName === HOLD_EVENT_STICKIES &&
        !overrides.sendQuestion
      ) {
        queueMicrotask(
          () => void owner.answer(context, screenAnswer(question)),
        );
        return true;
      }
      delivery.resolve(question);
      return overrides.sendQuestion?.(sender, question) ?? true;
    },
  });
  function start(
    route: Partial<MastraAgentTurnStartRequest["route"]> = {},
    ids: Partial<
      Pick<
        MastraAgentTurnStartRequest,
        | "turnId"
        | "chatSessionId"
        | "chatMessageId"
        | "userMessageId"
        | "fullyInjectedIds"
      >
    > = {},
  ) {
    return owner.start(context, {
      turnId,
      projectId,
      projectLoaded: true,
      chatSessionId: "chat",
      sessionVisible: true,
      writerSessionId: "writer",
      currentSceneId: "scene",
      chatMessageId: "message",
      userMessageId: "user",
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "start" },
      ],
      route: {
        provider: "anthropic",
        model: "fixture",
        endpointId: null,
        apiVariant: null,
        expectedOllamaEndpoint: null,
        thinking: null,
        effort: null,
        reasoningEnabled: null,
        reasoningEffort: null,
        webSearch: null,
        ...route,
      },
      systemCacheSegments: null,
      systemVolatileTail: null,
      fullyInjectedIds: [],
      tools: [...new Set(calls.flat().map((call) => call.name))],
      loop: {
        tokenBudget: 10000,
        maxToolCalls: 10,
        maxUserQuestions: 8,
        contextWindow: 32000,
        requestMaxOutputTokens: 4096,
        language: "ja",
        fallbackSystem: "system",
        ...(calls.flat().some(({ name }) => name === "run_research") && {
          research: { instructions: "read only", limitMessage: "summarize" },
        }),
        controlMessages: {
          callLimitMessage: "calls",
          tokenBudgetMessage: "tokens",
          userQuestionLimitMessage: "questions",
        },
      },
      ...ids,
    });
  }
  async function run() {
    const result = await start();
    expect(parseMastraAgentTurnStartResult(result)?.status).toBe("completed");
    if (result.status !== "completed" || !result.loopResult)
      throw new Error("missing loop result");
    return result.loopResult;
  }
  function stop() {
    const result = owner.cancel(context, { turnId });
    return result.status === "ok" && result.found;
  }
  return {
    start,
    backend,
    policyRow,
    profile,
    bindWriteCapability,
    issueWriteCapabilities,
    run,
    stop,
    owner,
    context,
    writer,
    question: delivery.promise,
    sendWriteCompleted,
    sends: () => sends,
  };
}
