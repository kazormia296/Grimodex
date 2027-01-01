import { expect, it, vi } from "vitest";
import { MASTRA_AGENT_WRITE_TOOL_NAMES } from "@/../electron/shared/mastraAgentTurnWire";
import { snapshotAgentTools } from "@/features/chat/agent/toolDefinitions";
import { useChatStore } from "@/features/chat/chatStore";
import i18next from "@/lib/i18n";
import {
  chatTurnMastraEngine,
  loadMastraTurnEngineDependencies,
} from "./chatTurnMastraEngine";
import {
  closed,
  damaged,
  denial,
  healthy,
  notice,
  prepare,
  start,
  valid,
} from "./mastraPolicy.testSupport";

vi.mock("@/lib/mastraAgentTurn", () => ({ startMastraAgentTurn: start }));
vi.mock("./mastraAgentTurnProductGate", () => ({
  MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN: true,
}));

it("門を開けると共有の書換え一覧の全件を Mastra の回に渡す", async () => {
  const h = prepare(valid);
  const writes = new Set<string>(MASTRA_AGENT_WRITE_TOOL_NAMES);
  const tools = snapshotAgentTools().filter(
    ({ name }) => name === "search_codex" || writes.has(name),
  );
  expect(tools).toHaveLength(MASTRA_AGENT_WRITE_TOOL_NAMES.length + 1);
  useChatStore.setState({ sessionAgentToolsSnapshot: tools });
  await h.send();
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]![0].tools).toEqual(tools.map(({ name }) => name));
  expect(h.fallback).not.toHaveBeenCalled();
  expect(
    chatTurnMastraEngine.mainToolNames.filter((name) => writes.has(name)),
  ).toEqual([...MASTRA_AGENT_WRITE_TOOL_NAMES]);
});

function expectFinite(value: unknown) {
  if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
  if (value && typeof value === "object")
    Object.values(value).forEach(expectFinite);
}

it("壊れた方針では要約せず、件数と世代を表示して本体の判定へ進む", async () => {
  const h = prepare(damaged);
  start.mockRejectedValue(denial);
  await h.send();
  expect(start).toHaveBeenCalledOnce();
  expect(h.summarize).not.toHaveBeenCalled();
  expect(h.fallback).not.toHaveBeenCalled();
  expect(h.toastError).toHaveBeenCalledWith(notice);
  expect(h.list).toHaveBeenCalled();
  const state = useChatStore.getState();
  expect(state).toMatchObject({ summaryCount: 1, maxSummaryGeneration: 3 });
  const request = start.mock.calls[0]![0];
  expectFinite([state, request, h.list.mock.calls]);
  expect(request.loop).toMatchObject({
    contextWindow: expect.any(Number),
    tokenBudget: expect.any(Number),
    maxToolCalls: expect.any(Number),
    maxUserQuestions: expect.any(Number),
    requestMaxOutputTokens: expect.any(Number),
  });
});

it("本体の停止を識別子にそろえて通知し、下書きを受理しない", async () => {
  const h = prepare(damaged);
  start.mockRejectedValue(denial);
  await h.send();
  expect(start).toHaveBeenCalledOnce();
  expect(h.failure.mock.calls[0]![0]).toMatchObject({
    message: "MASTRA_AI_POLICY_DAMAGED",
    cause: denial,
  });
  expect(h.failure).toHaveReturnedWith(
    expect.objectContaining({ fixed: notice }),
  );
  expect(h.toastError).toHaveBeenCalledWith(notice);
  expect(h.accepted).not.toHaveBeenCalled();
  expect(
    useChatStore.getState().messages.some((m) => m.content === "draft"),
  ).toBe(false);
});

it.each([valid, null])(
  "会話可能な作品では要約して本体が返答する: %s",
  async (policy) => healthy(policy, false),
);

it("作品の行がないときは要約する", async () => {
  const h = prepare(undefined);
  await h.send();
  expect(start).toHaveBeenCalledOnce();
  expect(h.summarize).toHaveBeenCalledOnce();
  expect(h.toastError).not.toHaveBeenCalledWith(notice);
});

it("会話オフと読めるときは送信前の会話オフの停止が先に働く", async () => {
  const h = prepare(
    JSON.stringify({
      preset: "full",
      toggles: { chat: false, bodyWrite: 1, analysis: true },
    }),
  );
  await h.send();
  expect(h.attempt).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(h.summarize).not.toHaveBeenCalled();
  expect(h.toastError).toHaveBeenCalledWith(
    i18next.t("aiPolicy.disabledReason.policy"),
  );
  expect(h.classify).toHaveBeenCalledOnce();
  expect(h.getProject).not.toHaveBeenCalled();
  const dependencies = await loadMastraTurnEngineDependencies();
  expect(dependencies.summaryDeferred(h.projectId)).toBe(false);
});

it.each([damaged, valid])(
  "文脈の上限に当たったときは使用量を保持し、内部符号を表示しない: %s",
  async (policy) => {
    const h = prepare(policy);
    start.mockResolvedValue({
      kind: "context-window-exceeded",
      overflowTokens: 1,
      usage: {
        contextTokens: 8193,
        toolTokens: 0,
        envelopeTokens: 0,
        safetyMarginTokens: 0,
        inputTokens: 8193,
        outputReservedTokens: 0,
        reservedTotalTokens: 8193,
        contextWindow: 8192,
        remainingTokens: 0,
        overflowTokens: 1,
      },
    });
    await h.send();
    expect(start).toHaveBeenCalledOnce();
    expect(useChatStore.getState().contextWindowUsage?.overflowTokens).toBe(1);
    expect(useChatStore.getState().error).toBe(
      i18next.t("chat.contextLimitExceeded"),
    );
    expect(h.toastError).toHaveBeenCalledWith(
      i18next.t("chat.contextLimitExceeded"),
    );
    expect(h.toastError).not.toHaveBeenCalledWith(notice);
    expect(h.summarize).toHaveBeenCalledTimes(policy === damaged ? 0 : 1);
    expect(h.fallback).not.toHaveBeenCalled();
  },
);

it("本体が閉じていると分かった次の回に要約する", async () => {
  const h = prepare(damaged);
  start.mockResolvedValue(closed);
  await h.send();
  expect(start).toHaveBeenCalledOnce();
  expect(h.fallback).toHaveBeenCalledOnce();
  expect(h.summarize).not.toHaveBeenCalled();
  await h.send();
  expect(h.attempt).toHaveLastReturnedWith(null);
  expect(start).toHaveBeenCalledOnce();
  expect(h.fallback).toHaveBeenCalledTimes(2);
  expect(h.summarize).toHaveBeenCalledOnce();
});
