import { describe, expect, it, vi } from "vitest";
import { SESSION_PLAN_READ_TOOL_NAME } from "../../shared/sessionPlanTools.js";
import {
  createSessionPlanReadBinding,
  createSessionPlanReadDefinition,
  parseSessionPlanReadResult,
  SESSION_PLAN_READ_DESCRIPTION,
} from "./sessionPlanRead.js";

function task(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "task-1",
    version: 2,
    title: "Scene A",
    criterion: "The chase is written.",
    expectsWrite: true,
    status: "in_progress",
    statusReason: null,
    doneBy: null,
    ...overrides,
  };
}

function plan(tasks: unknown[] = [task()]) {
  return { planId: "plan-1", version: 3, tasks };
}

function makeBinding(raw: unknown) {
  const sessionWorkMain = vi.fn(async () => JSON.stringify(raw));
  const assertLive = vi.fn();
  const assertAuthority = vi.fn(async () => undefined);
  const binding = createSessionPlanReadBinding({
    backend: { sessionWorkMain },
    projectId: "novel",
    chatSessionId: "chat-1",
    assertAuthority,
    assertLive,
    countTokens: (text) => text.length,
  });
  return { binding, sessionWorkMain, assertLive, assertAuthority };
}

describe("get_session_plan definition and binding", () => {
  it("is named by the shared constant and carries no model parameters", () => {
    expect(SESSION_PLAN_READ_TOOL_NAME).toBe("get_session_plan");
    const definition = createSessionPlanReadDefinition();
    expect(definition).toEqual({
      name: "get_session_plan",
      description: SESSION_PLAN_READ_DESCRIPTION,
      inputSchema: { type: "object", properties: {}, required: [] },
    });
    expect(makeBinding(null).binding.name).toBe("get_session_plan");
  });

  it("reads through the main-only bridge with the turn's scope and returns only model-facing fields", async () => {
    const raw = {
      planId: "plan-1",
      version: 3,
      links: [{ linkId: "link-secret", refId: "ref-secret" }],
      tasks: [
        {
          ...task(),
          linkIds: ["link-secret"],
        },
      ],
    };
    const { binding, sessionWorkMain } = makeBinding(raw);
    const result = await binding.execute(undefined, {
      toolCallId: "call-1",
      signal: new AbortController().signal,
    });

    expect(sessionWorkMain).toHaveBeenCalledTimes(1);
    expect(sessionWorkMain).toHaveBeenCalledWith({
      projectId: "novel",
      chatSessionId: "chat-1",
      op: "read_plan",
    });
    expect(JSON.parse(result.text)).toEqual({
      plan: {
        planId: "plan-1",
        version: 3,
        tasks: [
          {
            taskId: "task-1",
            version: 2,
            title: "Scene A",
            criterion: "The chase is written.",
            expectsWrite: true,
            status: "in_progress",
            statusReason: null,
            doneBy: null,
          },
        ],
      },
    });
    expect(result.text).not.toContain("link-secret");
    expect(result.text).not.toContain("ref-secret");
    expect(result.summary).toBe("active plan with 1 task(s)");
  });

  it("returns a null plan when the conversation has no active plan", async () => {
    const { binding } = makeBinding(null);
    const result = await binding.execute(
      {},
      {
        toolCallId: "call-1",
        signal: new AbortController().signal,
      },
    );
    expect(result.text).toBe('{"plan":null}');
    expect(result.summary).toBe("no active plan");
  });

  it("counts the tokens of the text it returns", async () => {
    const sessionWorkMain = vi.fn(async () => "null");
    const binding = createSessionPlanReadBinding({
      backend: { sessionWorkMain },
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => undefined,
      assertLive: () => undefined,
      countTokens: () => 42,
    });
    const result = await binding.execute(undefined, {
      toolCallId: "call-1",
      signal: new AbortController().signal,
    });
    expect(result.tokensUsed).toBe(42);
  });

  it("refuses any input the model supplies, before the bridge is called", async () => {
    for (const args of [
      { projectId: "other" },
      { chatSessionId: "other-chat" },
      { op: "read_plan" },
      { plan: null },
      [],
      "text",
    ]) {
      const { binding, sessionWorkMain } = makeBinding(null);
      await expect(
        binding.execute(args, {
          toolCallId: "call-1",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("SESSION_PLAN_INPUT_INVALID");
      expect(sessionWorkMain).not.toHaveBeenCalled();
    }
  });

  it("checks the turn's authority before the call and liveness after it", async () => {
    const { binding, sessionWorkMain, assertLive, assertAuthority } =
      makeBinding(plan());
    await binding.execute(undefined, {
      toolCallId: "call-1",
      signal: new AbortController().signal,
    });
    expect(assertAuthority).toHaveBeenCalledTimes(1);
    expect(assertLive).toHaveBeenCalledTimes(1);
    expect(sessionWorkMain).toHaveBeenCalledTimes(1);
  });

  it("does not call the bridge when the turn has already stopped", async () => {
    const sessionWorkMain = vi.fn(async () => "null");
    const binding = createSessionPlanReadBinding({
      backend: { sessionWorkMain },
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => {
        throw new Error("MASTRA_TURN_STOPPED");
      },
      assertLive: () => undefined,
      countTokens: () => 1,
    });
    await expect(
      binding.execute(undefined, {
        toolCallId: "call-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("MASTRA_TURN_STOPPED");
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("does not read the plan when the chat policy no longer allows the turn (D42)", async () => {
    const sessionWorkMain = vi.fn(async () => JSON.stringify(plan()));
    const binding = createSessionPlanReadBinding({
      backend: { sessionWorkMain },
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => {
        throw new Error("MASTRA_AGENT_LOOP_STOPPED");
      },
      assertLive: () => undefined,
      countTokens: () => 1,
    });
    await expect(
      binding.execute(undefined, {
        toolCallId: "call-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("MASTRA_AGENT_LOOP_STOPPED");
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("discards the result when the turn stops during the call", async () => {
    let calls = 0;
    const binding = createSessionPlanReadBinding({
      backend: { sessionWorkMain: vi.fn(async () => JSON.stringify(plan())) },
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => undefined,
      assertLive: () => {
        calls += 1;
        // 読みでは、確認（assertAuthority）の後、N-API の後に一度だけ assertLive を呼ぶ。
        if (calls === 1) throw new Error("MASTRA_TURN_STOPPED");
      },
      countTokens: () => 1,
    });
    await expect(
      binding.execute(undefined, {
        toolCallId: "call-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("MASTRA_TURN_STOPPED");
  });

  it("fails closed when the bridge is absent from the backend", async () => {
    const binding = createSessionPlanReadBinding({
      backend: {},
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => undefined,
      assertLive: () => undefined,
      countTokens: () => 1,
    });
    await expect(
      binding.execute(undefined, {
        toolCallId: "call-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("SESSION_PLAN_BACKEND_UNAVAILABLE");
  });

  it("maps a native rejection to the fixed refusal code and passes none of its text on", async () => {
    const binding = createSessionPlanReadBinding({
      backend: {
        sessionWorkMain: vi.fn(async () => {
          throw new Error("panic: spawn_blocking join error (native text)");
        }),
      },
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => undefined,
      assertLive: () => undefined,
      countTokens: () => 1,
    });
    await expect(
      binding.execute(undefined, {
        toolCallId: "call-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/^SESSION_PLAN_REFUSED$/);
  });

  it("rejects a scope that is not an identifier when it is created", () => {
    expect(() =>
      createSessionPlanReadBinding({
        backend: { sessionWorkMain: vi.fn(async () => "null") },
        projectId: "",
        chatSessionId: "chat-1",
        assertAuthority: async () => undefined,
        assertLive: () => undefined,
        countTokens: () => 1,
      }),
    ).toThrow("SESSION_PLAN_SCOPE_INVALID");
  });
});

describe("parseSessionPlanReadResult", () => {
  it("accepts the null fields and returns null for no active plan", () => {
    expect(parseSessionPlanReadResult("null")).toBeNull();
    expect(
      parseSessionPlanReadResult(
        JSON.stringify(
          plan([
            task({ criterion: null, statusReason: null, doneBy: "agent" }),
          ]),
        ),
      ),
    ).toEqual({
      planId: "plan-1",
      version: 3,
      tasks: [
        {
          taskId: "task-1",
          version: 2,
          title: "Scene A",
          criterion: null,
          expectsWrite: true,
          status: "in_progress",
          statusReason: null,
          doneBy: "agent",
        },
      ],
    });
  });

  it("counts an identifier in code points, so 256 astral characters are accepted", () => {
    // 1 文字が UTF-16 の 2 単位。Rust（validate_id）と同じく、文字の数で上限を見る。
    const id = "\u{20000}".repeat(256);
    const parsed = parseSessionPlanReadResult(
      JSON.stringify(plan([task({ taskId: id })])),
    );
    expect(parsed?.tasks[0]?.taskId).toBe(id);
  });

  it.each([
    ["not JSON", "not json"],
    ["a non-string value", 12],
    [
      "a task id of 257 astral characters",
      JSON.stringify(plan([task({ taskId: "\u{20000}".repeat(257) })])),
    ],
    ["an empty object", "{}"],
    ["an unknown status", JSON.stringify(plan([task({ status: "unknown" })]))],
    ["an unknown done-by", JSON.stringify(plan([task({ doneBy: "robot" })]))],
    ["an empty title", JSON.stringify(plan([task({ title: "" })]))],
    [
      "a title over 200 code points",
      JSON.stringify(plan([task({ title: "a".repeat(201) })])),
    ],
    [
      "a criterion over 500 code points",
      JSON.stringify(plan([task({ criterion: "a".repeat(501) })])),
    ],
    [
      "a non-boolean expectsWrite",
      JSON.stringify(plan([task({ expectsWrite: "yes" })])),
    ],
    [
      "more tasks than the read bound allows",
      JSON.stringify(plan(Array.from({ length: 501 }, () => task()))),
    ],
    ["a missing plan id", JSON.stringify({ version: 1, tasks: [] })],
  ])("fails closed on %s", (_label, input) => {
    expect(() => parseSessionPlanReadResult(input)).toThrow(
      "SESSION_PLAN_RESULT_INVALID",
    );
  });
});

describe("reading a plan that has more than the write limit", () => {
  it("reads 51 tasks after a closed task was moved back into an active plan", () => {
    const tasks = Array.from({ length: 51 }, () => task({ status: "ready" }));
    const parsed = parseSessionPlanReadResult(
      JSON.stringify({ planId: "plan-1", version: 2, tasks }),
    );
    expect(parsed?.tasks).toHaveLength(51);
  });
});
