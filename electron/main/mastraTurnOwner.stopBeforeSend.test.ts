import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { AiAuditEventInput } from "../shared/aiAuditEvents.js";
import { DEFAULT_AUTHOR_MEMORY_SETTINGS } from "../shared/authorMemorySettings.js";
import { dispatchInvoke, type NapiBackendLike } from "../shared/ipcContract.js";
import { parseMastraAgentTurnStartResult } from "../shared/mastraAgentTurnWire.js";
import { deferred } from "../test-fixtures/deferred.js";
import { createAgentLanguageModel } from "./mastra/agentLanguageModel.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type {
  MemoryStepRead,
  NativeMemoryBackend,
} from "./mastra/napiMemoryBackend.js";
import {
  fixture,
  records,
  writes,
} from "./mastraTurnOwner.stopWrite.testSupport.js";

// 記憶が有効な回の設定。段の経路（durableRun）を通すために要る。
function memoryOn(): Partial<Pick<NapiBackendLike, "authorMemorySettingsGet">> {
  return {
    authorMemorySettingsGet: async () =>
      JSON.stringify({
        ...DEFAULT_AUTHOR_MEMORY_SETTINGS,
        semanticRecall: true,
      }),
  };
}

function memoryRun(opened: MemoryStepRead[] = []) {
  const receipt = async (read: MemoryStepRead) => {
    opened.push(read);
    const { runId, stepNumber } = read;
    return JSON.stringify({ runId, stepNumber, sdkMessageId: "message" });
  };
  return {
    memoryOwner: new MemoryRuntimeOwner({
      memoryStepOpen: receipt,
      memoryStepFill: receipt,
      memoryStepClose: receipt,
      memoryMessageWrite: async ({ messages }: { messages: unknown[] }) =>
        JSON.stringify(messages),
      memoryResourceRead: async () => '{"id":"resource"}',
      memoryThreadRead: async () =>
        '{"id":"chat","resourceId":"resource","title":"test"}',
      memoryMessageRead: async () =>
        '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
    } as unknown as NativeMemoryBackend),
    memoryRunRecorder: { resolveMastraMemoryRun: () => "trusted-run" },
  };
}

const response = (index: number) => ({
  blocks: [{ type: "tool_use", ...writes[index] }],
  stopReason: "tool_use",
});

/** 停止と行き違いに届く応答の使用量。 */
const lateUsage = { inputTokens: 3, outputTokens: 2 };

type Phase = "first" | "policy" | "begin" | "dispatched" | "native" | "issue";
/** 2 回目の応答が最後まで届く段。記憶つきの回で確かめる。 */
const isReceived = (phase: Phase) => phase === "native" || phase === "issue";

function setup(
  phase: Phase,
  fail?: "request.dispatched" | "execution.cancelled",
  policyRows?: unknown[],
) {
  const memoryOpened: MemoryStepRead[] = [];
  const h = fixture(
    writes,
    "",
    isReceived(phase) ? memoryRun(memoryOpened) : {},
    isReceived(phase) ? memoryOn() : {},
  );
  const entered = deferred<void>();
  const release = deferred<void>();
  const hold = async () => {
    entered.resolve();
    await release.promise;
  };
  const read = h.backend.dbExecute;
  h.backend.dbExecute = async (...args) => {
    if (
      args[0].includes("ai_policy") &&
      (phase === "first" ||
        (phase === "policy" && h.sendWriteCompleted.mock.calls.length === 1))
    ) {
      if (policyRows) return JSON.stringify({ rows: policyRows });
      await hold();
    }
    return read(...args);
  };
  const events: AiAuditEventInput[] = [];
  h.backend.aiAuditAppendBatch = async (_, __, batch) => {
    const rows = batch as AiAuditEventInput[];
    const type = rows[0]!.eventType;
    if (events.length && rows[0]!.executionId !== events[0]!.executionId) {
      if (type === fail) throw new Error("append failed");
      if (
        (phase === "begin" && type === "execution.started") ||
        (phase === "dispatched" && type === "request.dispatched")
      )
        await hold();
    }
    events.push(...rows);
    return "{}";
  };
  const send = h.backend.sendAgentMessage!;
  const replies: unknown[] = [];
  h.backend.sendAgentMessage = async (...args) => {
    let raw = await send(...args);
    if (isReceived(phase) && h.sends() === 2) {
      if (phase === "native") await hold();
      raw = JSON.stringify({ ...JSON.parse(raw), ...lateUsage });
    }
    replies.push(JSON.parse(raw));
    return raw;
  };
  const issue = h.issueWriteCapabilities.getMockImplementation()!;
  h.issueWriteCapabilities.mockImplementation(async (...args) => {
    if (phase === "issue" && h.sends() === 2) await hold();
    return issue(...args);
  });
  const started = h.start();
  async function stop(force = false) {
    await Promise.race([
      entered.promise,
      started.then(() => {
        throw new Error(`missed ${phase}`);
      }),
    ]);
    expect(h.stop()).toBe(true);
    const quiesced = force ? h.owner.quiesceForProfileEgress() : undefined;
    release.resolve();
    await quiesced;
    return started;
  }
  const audit = () =>
    events.map(({ executionId, eventType }) => [executionId, eventType]);
  return { ...h, events, audit, started, stop, replies, memoryOpened };
}

it("壊れた AI 使用ポリシーによる送信前の停止を区別する", async () => {
  const h = setup("first", undefined, [{ ai_policy: "not-json" }]);
  const error = await h.started.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    message:
      "MASTRA_AI_POLICY_DAMAGED: the AI usage policy is damaged; the turn was stopped before dispatch",
  });
  expect(
    Object.getPrototypeOf(Object.getPrototypeOf(error)).constructor.name,
  ).toBe("MastraTurnCancelled");
  expect(h.audit()).toEqual([]);
  expect(h.sends()).toBe(0);
  expect(h.owner.slotsInUse()).toBe(0);
  const envelope = await dispatchInvoke(
    "mastra_agent_turn_start",
    {},
    {
      backend: h.backend,
      shell: { mastra_agent_turn_start: () => h.started },
    },
  );
  expect(envelope).toMatchObject({
    ok: false,
    error: expect.stringMatching(/^MASTRA_AI_POLICY_DAMAGED:/),
  });
  const source = readFileSync(
    new URL("./mastraTurnOwner.ts", import.meta.url),
    "utf8",
  );
  expect(source).toMatch(
    /if \(!projectAiChatPolicyAllows\(rawPolicy\)\) \{\s*turn\.userStop = true;\s*turn\.cancelObserved = true;/,
  );
});

it.each([
  [
    "会話オフ",
    [
      {
        ai_policy: JSON.stringify({
          preset: "full",
          toggles: { chat: false, bodyWrite: true, analysis: true },
        }),
      },
    ],
  ],
  [
    "型が異なる会話オフ",
    [
      {
        ai_policy: JSON.stringify({
          preset: "full",
          toggles: { chat: false, bodyWrite: 1, analysis: true },
        }),
      },
    ],
  ],
  ["行なし", []],
  ["複数行", [{ ai_policy: "bad" }, { ai_policy: null }]],
  ["列なし", [{}]],
] as const)("%s の停止は MastraTurnCancelled になる", async (_, rows) => {
  const h = setup("first", undefined, [...rows]);
  await expect(h.started).rejects.toMatchObject({
    name: "MastraTurnCancelled",
    message: "MASTRA_AGENT_TURN_CANCELLED: the turn was stopped by the user",
  });
  expect(h.audit()).toEqual([]);
  expect(h.sends()).toBe(0);
});

const success = [
  "execution.started",
  "request.prepared",
  "request.dispatched",
  "response.completed",
  "execution.succeeded",
];

it.each([
  ["S1", "policy"],
  ["S2-a", "begin"],
  ["S2-b", "dispatched"],
  ["S2-c", "native"],
  ["S2-d", "issue"],
] as const)(
  "%s: Stop during %s returns only the completed execution",
  async (_, phase) => {
    const h = setup(phase);
    const result = await h.stop();
    const a = h.events[0]!.executionId;
    const b = h.events[success.length]?.executionId;
    if (phase !== "policy") {
      expect(b).toBeDefined();
      expect(b).not.toBe(a);
    }
    expect(h.audit()).toEqual([
      ...success.map((type) => [a, type]),
      ...(phase === "policy"
        ? []
        : [
            "execution.started",
            "request.prepared",
            ...(phase === "begin" ? [] : ["request.dispatched"]),
            // 停止と行き違いに届いた応答は、使った量を監査に残す。
            ...(isReceived(phase)
              ? ["response.completed", "execution.succeeded"]
              : ["execution.cancelled"]),
          ].map((type) => [b, type])),
    ]);
    if (isReceived(phase))
      expect(h.events.at(-1)!.payload).toMatchObject({ usage: lateUsage });
    expect(h.owner.slotsInUse()).toBe(0);
    expect(h.sends()).toBe(isReceived(phase) ? 2 : 1);
    const late = { ...response(1), ...lateUsage };
    expect(h.replies).toEqual(
      isReceived(phase) ? [response(0), late] : [response(0)],
    );
    // Only a stop during the issue lets B reach the issuer; its tool never runs.
    expect(h.issueWriteCapabilities.mock.calls.map(([, , raw]) => raw)).toEqual(
      phase === "issue" ? [response(0), late] : [response(0)],
    );
    expect(h.writer).toHaveBeenCalledOnce();
    expect(h.sendWriteCompleted).toHaveBeenCalledOnce();
    // 段の経路を通ったこと：記憶が有効な native の回だけ、信頼された Run で段を開く。
    if (isReceived(phase)) {
      expect(h.memoryOpened.map(({ runId }) => runId)).toContain("trusted-run");
    } else {
      expect(h.memoryOpened).toEqual([]);
    }
    expect(parseMastraAgentTurnStartResult(result)?.status).toBe("completed");
    if (result.status !== "completed" || !result.loopResult)
      throw new Error("missing loop result");
    expect(result.executionId).toBe(a);
    expect(result.response).toEqual(response(0));
    expect(result.loopResult.stoppedReason).toBe("aborted");
    expect(result.loopResult.usage.totalTokens).toBe(records[0]!.tokensUsed);
    expect(result.loopResult.toolCallRecords).toEqual([records[0]]);
  },
);

it("Stop before a memory read between sends remains a cancellation", async () => {
  const h = fixture(
    [],
    "",
    {
      ...memoryRun(),
      loadRuntime: async () => ({
        createMastraAgentRuntime: () => ({
          async runTurn(input) {
            const memory = input.memory!;
            expect(memory.durableRun?.runId).toBe("trusted-run");
            const { model } = createAgentLanguageModel({
              ...input,
              originalTools: [],
              fixedRequestOptions: {
                route: input.route,
                systemCacheSegments: input.systemCacheSegments
                  ? [...input.systemCacheSegments]
                  : null,
                systemVolatileTail: input.systemVolatileTail,
              },
            });
            await model.doGenerate({
              prompt: [
                { role: "system", content: input.instructions },
                { role: "user", content: [{ type: "text", text: "start" }] },
              ],
            });
            expect(h.stop()).toBe(true);
            await memory.backend.memoryResourceRead({
              operation: "get",
              projectId: memory.projectId,
            });
          },
        }),
      }),
    },
    memoryOn(),
  );
  await expect(h.start()).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
  expect(h.sends()).toBe(1);
});

// 記憶が全部 off の回は、記憶の窓があっても信頼された Run を渡さない。送信の間の停止は、記憶の読みが無くても効く。
it("with memory off no durable run is passed, and a stop after the send is still a cancellation", async () => {
  const seen: unknown[] = [];
  const h = fixture([], "", {
    ...memoryRun(),
    loadRuntime: async () => ({
      createMastraAgentRuntime: () => ({
        async runTurn(input) {
          expect(input.memory).toBeDefined();
          seen.push(input.memory?.durableRun);
          const { model } = createAgentLanguageModel({
            ...input,
            originalTools: [],
            fixedRequestOptions: {
              route: input.route,
              systemCacheSegments: input.systemCacheSegments
                ? [...input.systemCacheSegments]
                : null,
              systemVolatileTail: input.systemVolatileTail,
            },
          });
          await model.doGenerate({
            prompt: [
              { role: "system", content: input.instructions },
              { role: "user", content: [{ type: "text", text: "start" }] },
            ],
          });
          expect(h.stop()).toBe(true);
        },
      }),
    }),
  });
  await expect(h.start()).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
  expect(seen).toEqual([undefined]);
  expect(h.sends()).toBe(1);
});

it("S3: Stop before the first send remains a cancellation", async () => {
  const h = setup("first");
  await expect(h.stop()).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
  expect(h.audit()).toEqual([]);
  expect(h.sends()).toBe(0);
});

it("S3: a forced abort wins and closes the pending B execution", async () => {
  const h = setup("begin");
  await expect(h.stop(true)).rejects.toThrow(
    /MASTRA_AGENT_TURN_ABORTED: restricted/,
  );
  expect(h.sends()).toBe(1);
  const b = h.events[success.length]!.executionId;
  expect(b).not.toBe(h.events[0]!.executionId);
  expect(h.events.at(-1)).toMatchObject({
    executionId: b,
    eventType: "execution.failed",
    payload: { remoteOutcome: "unknown" },
  });
});

it("S4: a failed B dispatch append without Stop is still an error", async () => {
  const h = setup("dispatched", "request.dispatched");
  await expect(h.started).rejects.toThrow(/append failed/);
  expect(h.sends()).toBe(1);
  expect(h.events.at(-1)).toMatchObject({
    executionId: h.events[success.length]!.executionId,
    eventType: "execution.failed",
  });
});

it("a failed cancellation append is not a completed Stop", async () => {
  const h = setup("begin", "execution.cancelled");
  await expect(h.stop()).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
  expect(h.sends()).toBe(1);
});
