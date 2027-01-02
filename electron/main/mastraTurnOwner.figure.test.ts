import { expect, it, vi } from "vitest";
import { parseChatFigureInput } from "../shared/chatFigure.js";
import { parseMastraAgentTurnAnswerRequest } from "../shared/mastraAgentTurnWire.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { createRecordingAudit } from "./mastra/agentModel.testSupport.js";
import { fixture } from "./mastraTurnOwner.stopWrite.testSupport.js";

vi.mock("../shared/chatFigureAvailability.js", () => ({
  CHAT_FIGURES_OPEN: true,
}));

const name = "show_figure";
const native = { resolvedToolProtocol: "native" } as const;
const args = {
  title: "図",
  nodes: [{ key: "a", name: "仮", id: "entry" }],
  edges: [],
};

it.each([
  "ollama",
  "openai-compatible",
  "sakana",
  "ai-novelist",
  "hermes",
] as const)("%s への切替時は図の宣言を受け付けない", async (target) => {
  const h = fixture([{ id: "call", name, input: args }]);
  const route =
    target === "hermes"
      ? { resolvedToolProtocol: target }
      : { ...native, provider: target };
  await expect(
    h.start(route as Parameters<typeof h.start>[0]),
  ).resolves.toMatchObject({ status: "refused" });
  expect(h.sends()).toBe(0);
});

it("agentRuntime は図を許可する旗が開いていても Ollama への宣言を監査前に断る", async () => {
  const { createMastraAgentRuntime, MASTRA_AGENT_TOOL_ALLOWLIST } =
    await import("./mastra/agentRuntime.js");
  expect(MASTRA_AGENT_TOOL_ALLOWLIST).toContain(name);
  const audit = createRecordingAudit({
    expectedWorkspacePath: "/workspace",
    projectId: "project",
    operationId: "operation",
    parentExecutionId: null,
    pathId: "chat_agent_main",
  });
  const send = vi.fn();
  await expect(
    createMastraAgentRuntime().runTurn({
      instructions: "system",
      messages: [{ role: "user", content: "task" }],
      route: {
        ...native,
        provider: "ollama",
        model: "test",
        endpointId: null,
        apiVariant: null,
        expectedOllamaEndpoint: null,
        thinking: null,
        effort: null,
        reasoningEnabled: null,
        reasoningEffort: null,
        webSearch: null,
      },
      systemCacheSegments: null,
      systemVolatileTail: null,
      signal: new AbortController().signal,
      toolNames: [name],
      audit,
      send,
    }),
  ).rejects.toMatchObject({
    name: "MastraAgentToolNotAllowedError",
    toolNames: [name],
  });
  expect(send).not.toHaveBeenCalled();
  expect(audit.events).toEqual([]);
});

it.each([null, "図", 1, { title: "図" }])(
  "図の引数 %j の失敗を記録し、訂正は一度だけ受け付ける",
  async (input) => {
    const h = fixture(
      [1, 2, 3].map((n) => ({ id: `bad-${n}`, name, input: input as object })),
    );
    const send = vi.spyOn(h.backend, "sendAgentMessage");
    const result = await h.start(native);
    expect(result).toMatchObject({
      status: "completed",
      loopResult: {
        toolCallRecords: [1, 2, 3].map(() => ({
          name,
          params: {
            kind: "relation",
            title: input && typeof input === "object" ? "図" : "",
          },
        })),
      },
    });
    const messages = (send.mock.calls.at(-1)![0] as AgentWireArgs).messages;
    expect(messages.filter((m) => m.role === "tool_result")).toMatchObject([
      { toolUseId: "bad-1", content: expect.stringContaining("retry once") },
      {
        toolUseId: "bad-2",
        content: expect.stringContaining("answer in text"),
      },
      {
        toolUseId: "bad-3",
        content: expect.stringContaining("answer in text"),
      },
    ]);
  },
);

it.each([
  { copies: 1, fixes: ["注記の改行を空白にしました。"] },
  {
    copies: 2,
    fixes: ["注記の改行を空白にしました。", "重複した線をまとめました。"],
  },
])(
  "改行入りの注記と同じ線 $copies 本を補正して図に残す",
  async ({ copies, fixes }) => {
    const edge = { from: "a", to: "b", label: "友人", direction: "none" };
    const input = {
      title: "図",
      nodes: [
        { key: "a", name: "甲" },
        { key: "b", name: "乙" },
      ],
      edges: Array(copies).fill(edge),
      note: "前\n後",
    };
    const h = fixture([{ id: "call", name, input }]);
    const start = h.start(native);
    const question = await h.question;
    const checked = parseChatFigureInput(question.args, () => null);
    if (!checked.ok) throw new Error(checked.reason);
    expect(checked.fixes).toEqual(fixes);
    const answer = parseMastraAgentTurnAnswerRequest({
      requestId: question.requestId,
      result: {
        toolCallId: question.toolCallId,
        name,
        content: { shown: true, fixes: checked.fixes },
        figure: checked.figure,
        summary: "shown",
        tokensUsed: 1,
      },
    });
    if (!answer.ok) throw new Error(answer.issue);
    await h.owner.answer(h.context, answer.value);
    await expect(start).resolves.toMatchObject({
      loopResult: {
        toolCallRecords: [{ name, figure: { note: "前 後", edges: [edge] } }],
      },
    });
  },
);

it("検査済みの図は記録だけに残し、モデルには表示結果だけを返す", async () => {
  const h = fixture([{ id: "call", name, input: args }]);
  const send = vi.spyOn(h.backend, "sendAgentMessage");
  const figure = {
    version: 1,
    kind: "relation",
    title: "図",
    note: null,
    nodes: [{ key: "a", name: "登録名", codexId: "entry" }],
    edges: [],
  } as const;
  const start = h.start(native);
  const { requestId, toolCallId, toolName } = await h.question;
  const content = { shown: true, fixes: [] };
  await h.owner.answer(h.context, {
    requestId,
    result: {
      toolCallId,
      name: toolName,
      content,
      figure,
      summary: "shown",
      tokensUsed: 1,
    },
  });
  await expect(start).resolves.toMatchObject({
    loopResult: {
      toolCallRecords: [
        { name, params: { title: "図", kind: "relation" }, figure },
      ],
    },
  });
  const messages = (send.mock.calls[1]![0] as AgentWireArgs).messages;
  expect(messages.at(-1)).toMatchObject({
    role: "tool_result",
    content: JSON.stringify(content),
  });
  expect(JSON.stringify(messages)).not.toContain("登録名");
});
