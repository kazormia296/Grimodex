import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { createM4ReadToolDefinitions } from "../../shared/agentReadToolDefinitions.js";
import {
  createRecordingAudit,
  loadMastraForTest,
} from "./agentModel.testSupport.js";
import type { MastraAgentTurnInput } from "./agentRuntime.js";
import type { AgentSend } from "./agentWire.js";

let runtime: typeof import("./agentRuntime.js");

beforeAll(async () => {
  await loadMastraForTest();
  runtime = await import("./agentRuntime.js");
});

afterEach(() => {
  vi.resetAllMocks();
});

afterAll(async () => {
  const { guard } = await loadMastraForTest();
  guard.restore();
  vi.resetModules();
  expect(guard.external()).toEqual([]);
});

function turn() {
  const audit = createRecordingAudit({
    expectedWorkspacePath: "/workspace",
    projectId: "project",
    operationId: "operation",
    parentExecutionId: null,
    pathId: "chat_agent_main",
  });
  const send = vi.fn<AgentSend>().mockResolvedValue({
    blocks: [{ type: "text", content: "done" }],
    stopReason: "end_turn",
  });
  const toolDefinitions = createM4ReadToolDefinitions();
  const bindings = ["search_events", "search_codex"].map((name) => ({
    name,
    description: name,
    readOnly: true,
    execute: async () => ({ text: "ok", summary: "ok", tokensUsed: 1 }),
  }));
  const input: MastraAgentTurnInput = {
    instructions: "system",
    messages: [{ role: "user", content: "task" }],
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
    systemCacheSegments: null,
    systemVolatileTail: null,
    signal: new AbortController().signal,
    countTokens: (text) => text.length,
    tokenBudget: 4000,
    toolDefinitions,
    bindings,
    audit,
    send,
  };
  return { input, send, audit };
}

it("toolNames の省略時は送信と監査に binding 順の定義だけを渡す", async () => {
  const { input, send, audit } = turn();
  await runtime.createMastraAgentRuntime().runTurn(input);
  const sent = send.mock.calls.map(([args]) => args.tools);
  const prepared = audit.events.flatMap((event) =>
    event.type === "begin" ? [event.request.tools] : [],
  );
  const expected = ["search_events", "search_codex"].map((name) =>
    createM4ReadToolDefinitions().find((tool) => tool.name === name),
  );
  expect(sent).toEqual([expected]);
  expect(prepared).toEqual([expected]);
  expect(JSON.stringify(send.mock.calls[0][0])).not.toContain(
    "Tool unavailable this turn.",
  );
});

it.each([
  {
    toolNames: ["search_events", "search_codex", "run_research"],
    outside: "run_research",
  },
  { toolNames: ["search_events"], outside: "search_codex" },
])(
  "許可の範囲を超える $outside を監査の前に断る",
  async ({ toolNames, outside }) => {
    const { input, send, audit } = turn();
    await expect(
      runtime.createMastraAgentRuntime().runTurn({ ...input, toolNames }),
    ).rejects.toMatchObject({
      name: "MastraAgentToolNotAllowedError",
      toolNames: [outside],
    });
    expect(send).not.toHaveBeenCalled();
    expect(audit.events).toEqual([]);
  },
);
