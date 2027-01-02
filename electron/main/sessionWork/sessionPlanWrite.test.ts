import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { SESSION_PLAN_UPDATE_TOOL_NAME } from "../../shared/sessionPlanTools.js";
import { SESSION_PLAN_LINKED_PROPOSAL_TOOL_NAME } from "./sessionPlanProposal.js";
import {
  createSessionPlanUpdateBinding,
  createSessionPlanUpdateDefinition,
  parseSessionPlanUpdateInput,
  SESSION_PLAN_PROPOSAL_TOOL_NAMES,
  SESSION_PLAN_UPDATE_DESCRIPTION,
  sameResponseDoneRefusals,
} from "./sessionPlanWrite.js";

const context = (): { toolCallId: string; signal: AbortSignal } => ({
  toolCallId: "call-1",
  signal: new AbortController().signal,
});

/** 決まった ID を順に返す発行機（試験の中だけ）。 */
function ids(...values: string[]): () => string {
  let index = 0;
  return () => {
    const value = values[index];
    index += 1;
    if (value === undefined) throw new Error("test ids exhausted");
    return value;
  };
}

function plan(taskCount: number, status = "ready") {
  return {
    planId: "plan-1",
    version: 3,
    tasks: Array.from({ length: taskCount }, (_, index) => ({
      taskId: `task-${index + 1}`,
      version: 1,
      title: `Task ${index + 1}`,
      criterion: null,
      expectsWrite: false,
      status,
      statusReason: null,
      doneBy: null,
    })),
  };
}

interface WriteOptions {
  readonly active?: unknown;
  readonly writeResult?: string | Error;
  readonly authority?: () => Promise<void>;
  readonly assertLive?: () => void;
  readonly issueId?: () => string;
}

function makeBinding(options: WriteOptions = {}) {
  const sessionWorkMain = vi.fn(async (payload: unknown) => {
    const op = (payload as { op: string }).op;
    if (op === "read_plan") return JSON.stringify(options.active ?? null);
    if (options.writeResult instanceof Error) throw options.writeResult;
    return options.writeResult ?? "null";
  });
  const assertAuthority = vi.fn(options.authority ?? (async () => undefined));
  const assertLive = vi.fn(options.assertLive ?? (() => undefined));
  const binding = createSessionPlanUpdateBinding({
    backend: { sessionWorkMain },
    projectId: "novel",
    chatSessionId: "chat-1",
    assertAuthority,
    assertLive,
    countTokens: (text) => text.length,
    maxCallsPerTurn: 10,
    issueId: options.issueId ?? ids("plan-new", "task-1", "task-2", "task-3"),
  });
  return { binding, sessionWorkMain, assertAuthority, assertLive };
}

function writePayloads(
  sessionWorkMain: ReturnType<typeof makeBinding>["sessionWorkMain"],
) {
  return sessionWorkMain.mock.calls
    .map(([payload]) => payload as Record<string, unknown>)
    .filter((payload) => payload.op !== "read_plan");
}

describe("update_session_plan definition", () => {
  it("names the shared tool and exposes only the four actions and their fields", () => {
    const definition = createSessionPlanUpdateDefinition();
    expect(definition.name).toBe(SESSION_PLAN_UPDATE_TOOL_NAME);
    expect(definition.description).toBe(SESSION_PLAN_UPDATE_DESCRIPTION);
    const schema = definition.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(
      [
        "action",
        "expectedPlanVersion",
        "expectedTaskVersion",
        "status",
        "statusReason",
        "taskId",
        "taskIds",
        "tasks",
      ].sort(),
    );
    expect(schema.properties.action?.enum).toEqual([
      "add_tasks",
      "set_task_status",
      "reorder_tasks",
      "raise_expects_write",
    ]);
    expect(schema.properties.status?.enum).toEqual([
      "ready",
      "in_progress",
      "blocked",
      "review",
      "done",
      "cancelled",
    ]);
    expect(schema.required).toEqual(["action"]);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe("parseSessionPlanUpdateInput", () => {
  it.each([
    "projectId",
    "chatSessionId",
    "op",
    "executionId",
    "doneBy",
    "actor",
    "planId",
    "stagingId",
  ])("refuses the key %s at the top level, whatever the action", (key) => {
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "set_task_status",
        taskId: "task-1",
        expectedTaskVersion: 1,
        status: "review",
        [key]: "x",
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "A", expectsWrite: false }],
        [key]: "x",
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
  });

  it("refuses identifiers for new tasks: taskId and planId inside a task", () => {
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ taskId: "task-x", title: "A", expectsWrite: false }],
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ planId: "plan-x", title: "A", expectsWrite: false }],
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
  });

  it("refuses a field that the chosen action does not take", () => {
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "set_task_status",
        taskId: "task-1",
        expectedTaskVersion: 1,
        status: "done",
        expectedPlanVersion: 1,
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "reorder_tasks",
        taskIds: ["task-1"],
        expectedPlanVersion: 1,
        taskId: "task-1",
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
  });

  it.each([
    undefined,
    null,
    [],
    "text",
    {},
    { action: "read_plan" },
    { action: 3 },
  ])("refuses a missing or unknown action (%j)", (args) => {
    expect(() => parseSessionPlanUpdateInput(args)).toThrow(
      "SESSION_PLAN_INPUT_INVALID",
    );
  });

  it("counts titles and criteria in code points, not code units", () => {
    expect(
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "🙂".repeat(200), expectsWrite: false }],
      }),
    ).toMatchObject({ action: "add_tasks" });
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "🙂".repeat(201), expectsWrite: false }],
      }),
    ).toThrow("SESSION_PLAN_LIMIT_EXCEEDED");
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "a".repeat(201), expectsWrite: false }],
      }),
    ).toThrow("SESSION_PLAN_LIMIT_EXCEEDED");
  });

  it("refuses an empty title and an empty task list", () => {
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "", expectsWrite: false }],
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
    expect(() =>
      parseSessionPlanUpdateInput({ action: "add_tasks", tasks: [] }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
  });

  it("refuses NUL and lone surrogates before anything reaches Rust", () => {
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "a\u0000b", expectsWrite: false }],
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "\uD83D", expectsWrite: false }],
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
  });

  it("limits criteria to 500 code points and treats an empty one as none", () => {
    expect(
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "A", criterion: "", expectsWrite: false }],
      }),
    ).toEqual({
      action: "add_tasks",
      tasks: [{ title: "A", criterion: null, expectsWrite: false }],
    });
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [
          { title: "A", criterion: "a".repeat(501), expectsWrite: false },
        ],
      }),
    ).toThrow("SESSION_PLAN_LIMIT_EXCEEDED");
  });

  it("limits the task list to fifty items", () => {
    const tasks = Array.from({ length: 51 }, () => ({
      title: "A",
      expectsWrite: false,
    }));
    expect(() =>
      parseSessionPlanUpdateInput({ action: "add_tasks", tasks }),
    ).toThrow("SESSION_PLAN_LIMIT_EXCEEDED");
  });

  it("requires a boolean expectsWrite", () => {
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "add_tasks",
        tasks: [{ title: "A", expectsWrite: "yes" }],
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
  });

  it("limits statusReason to 200 code points and accepts none", () => {
    expect(
      parseSessionPlanUpdateInput({
        action: "set_task_status",
        taskId: "task-1",
        expectedTaskVersion: 0,
        status: "blocked",
      }),
    ).toMatchObject({ statusReason: null });
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "set_task_status",
        taskId: "task-1",
        expectedTaskVersion: 0,
        status: "blocked",
        statusReason: "a".repeat(201),
      }),
    ).toThrow("SESSION_PLAN_LIMIT_EXCEEDED");
  });

  it.each(["finished", "Done", "done ", ["done"]])(
    "refuses a status that is not one of the six (%j)",
    (status) => {
      expect(() =>
        parseSessionPlanUpdateInput({
          action: "set_task_status",
          taskId: "task-1",
          expectedTaskVersion: 0,
          status,
        }),
      ).toThrow("SESSION_PLAN_INPUT_INVALID");
    },
  );

  it.each([1.5, -1, "2", null])(
    "refuses a version that is not a non-negative integer (%j)",
    (version) => {
      expect(() =>
        parseSessionPlanUpdateInput({
          action: "raise_expects_write",
          taskId: "task-1",
          expectedTaskVersion: version,
        }),
      ).toThrow("SESSION_PLAN_INPUT_INVALID");
    },
  );

  it("refuses duplicate task ids and an oversized reorder list", () => {
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "reorder_tasks",
        taskIds: ["task-1", "task-1"],
        expectedPlanVersion: 1,
      }),
    ).toThrow("SESSION_PLAN_INPUT_INVALID");
    const taskIds = Array.from({ length: 51 }, (_, i) => `task-${i}`);
    expect(() =>
      parseSessionPlanUpdateInput({
        action: "reorder_tasks",
        taskIds,
        expectedPlanVersion: 1,
      }),
    ).toThrow("SESSION_PLAN_LIMIT_EXCEEDED");
  });
});

describe("update_session_plan binding", () => {
  it("creates a plan with main-issued ids when none is active", async () => {
    const { binding, sessionWorkMain } = makeBinding({
      issueId: ids("plan-new", "task-1", "task-2"),
    });
    const result = await binding.execute(
      {
        action: "add_tasks",
        tasks: [
          {
            title: "Scene A",
            criterion: "The chase is written.",
            expectsWrite: true,
          },
          { title: "Scene B", expectsWrite: false },
        ],
      },
      context(),
    );
    expect(writePayloads(sessionWorkMain)).toEqual([
      {
        projectId: "novel",
        chatSessionId: "chat-1",
        op: "update_plan_agent",
        update: {
          kind: "add_tasks",
          planId: "plan-new",
          tasks: [
            {
              taskId: "task-1",
              title: "Scene A",
              criterion: "The chase is written.",
              expectsWrite: true,
            },
            {
              taskId: "task-2",
              title: "Scene B",
              criterion: null,
              expectsWrite: false,
            },
          ],
        },
      },
    ]);
    expect(JSON.parse(result.text)).toEqual({
      ok: true,
      taskIds: ["task-1", "task-2"],
    });
  });

  it("adds to the active plan the conversation already has", async () => {
    const { binding, sessionWorkMain } = makeBinding({
      active: plan(2),
      issueId: ids("task-3"),
    });
    await binding.execute(
      { action: "add_tasks", tasks: [{ title: "C", expectsWrite: false }] },
      context(),
    );
    const [write] = writePayloads(sessionWorkMain);
    expect(write).toMatchObject({
      update: { kind: "add_tasks", planId: "plan-1" },
    });
  });

  it("refuses an add that would pass fifty tasks, counting cancelled ones", async () => {
    const { binding, sessionWorkMain } = makeBinding({
      active: plan(49, "cancelled"),
      issueId: ids("task-x", "task-y"),
    });
    await expect(
      binding.execute(
        {
          action: "add_tasks",
          tasks: [
            { title: "A", expectsWrite: false },
            { title: "B", expectsWrite: false },
          ],
        },
        context(),
      ),
    ).rejects.toThrow("SESSION_PLAN_LIMIT_EXCEEDED");
    expect(writePayloads(sessionWorkMain)).toEqual([]);
  });

  it("sets a status without reading the plan first", async () => {
    const { binding, sessionWorkMain } = makeBinding();
    const result = await binding.execute(
      {
        action: "set_task_status",
        taskId: "task-1",
        expectedTaskVersion: 2,
        status: "done",
      },
      context(),
    );
    expect(sessionWorkMain).toHaveBeenCalledTimes(1);
    expect(writePayloads(sessionWorkMain)).toEqual([
      {
        projectId: "novel",
        chatSessionId: "chat-1",
        op: "set_task_status_agent",
        taskId: "task-1",
        expectedTaskVersion: 2,
        status: "review",
        statusReason: null,
      },
    ]);
    expect(JSON.parse(result.text)).toEqual({ ok: true });
  });

  it("refuses a reorder when the conversation has no active plan", async () => {
    const { binding, sessionWorkMain } = makeBinding();
    await expect(
      binding.execute(
        {
          action: "reorder_tasks",
          taskIds: ["task-1"],
          expectedPlanVersion: 3,
        },
        context(),
      ),
    ).rejects.toThrow("SESSION_PLAN_NO_ACTIVE_PLAN");
    expect(writePayloads(sessionWorkMain)).toEqual([]);
  });

  it("reorders the active plan with its own id, not one from the model", async () => {
    const { binding, sessionWorkMain } = makeBinding({ active: plan(2) });
    await binding.execute(
      {
        action: "reorder_tasks",
        taskIds: ["task-2", "task-1"],
        expectedPlanVersion: 3,
      },
      context(),
    );
    expect(writePayloads(sessionWorkMain)).toEqual([
      {
        projectId: "novel",
        chatSessionId: "chat-1",
        op: "update_plan_agent",
        update: {
          kind: "reorder_tasks",
          planId: "plan-1",
          expectedPlanVersion: 3,
          taskIds: ["task-2", "task-1"],
        },
      },
    ]);
  });

  it("raises expects-write on one task", async () => {
    const { binding, sessionWorkMain } = makeBinding();
    await binding.execute(
      {
        action: "raise_expects_write",
        taskId: "task-1",
        expectedTaskVersion: 2,
      },
      context(),
    );
    expect(writePayloads(sessionWorkMain)).toEqual([
      {
        projectId: "novel",
        chatSessionId: "chat-1",
        op: "update_plan_agent",
        update: {
          kind: "raise_expects_write",
          taskId: "task-1",
          expectedTaskVersion: 2,
        },
      },
    ]);
  });

  it("checks the turn's authority before the read and the write, and liveness after each call", async () => {
    const { binding, assertAuthority, assertLive } = makeBinding();
    await binding.execute(
      { action: "add_tasks", tasks: [{ title: "A", expectsWrite: false }] },
      context(),
    );
    expect(assertAuthority).toHaveBeenCalledTimes(1);
    expect(assertLive).toHaveBeenCalledTimes(2);
  });

  it("does not call the backend when the turn's authority is refused", async () => {
    const { binding, sessionWorkMain } = makeBinding({
      authority: async () => {
        throw new Error("MASTRA_AGENT_LOOP_STOPPED");
      },
    });
    await expect(
      binding.execute(
        {
          action: "set_task_status",
          taskId: "task-1",
          expectedTaskVersion: 0,
          status: "review",
        },
        context(),
      ),
    ).rejects.toThrow("MASTRA_AGENT_LOOP_STOPPED");
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("does not check authority or call the backend for a refused input", async () => {
    const { binding, sessionWorkMain, assertAuthority } = makeBinding();
    await expect(
      binding.execute(
        { action: "add_tasks", projectId: "other", tasks: [] },
        context(),
      ),
    ).rejects.toThrow("SESSION_PLAN_INPUT_INVALID");
    expect(assertAuthority).not.toHaveBeenCalled();
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("maps the version conflict to its fixed code", async () => {
    const { binding } = makeBinding({
      writeResult: new Error("version-conflict"),
    });
    await expect(
      binding.execute(
        {
          action: "set_task_status",
          taskId: "task-1",
          expectedTaskVersion: 0,
          status: "review",
        },
        context(),
      ),
    ).rejects.toThrow("SESSION_PLAN_VERSION_CONFLICT");
  });

  it("does not pass the native error text on to the model or the UI", async () => {
    const { binding } = makeBinding({
      writeResult: new Error("invalid input: internal detail 7f3a"),
    });
    const error = await binding
      .execute(
        {
          action: "set_task_status",
          taskId: "task-1",
          expectedTaskVersion: 0,
          status: "review",
        },
        context(),
      )
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("SESSION_PLAN_REFUSED");
    expect((error as Error).message).not.toContain("internal detail");
  });

  it("refuses a write result other than null", async () => {
    const { binding } = makeBinding({ writeResult: "{}" });
    await expect(
      binding.execute(
        {
          action: "raise_expects_write",
          taskId: "task-1",
          expectedTaskVersion: 0,
        },
        context(),
      ),
    ).rejects.toThrow("SESSION_PLAN_RESULT_INVALID");
  });

  it("discards the success when the turn stops during the write", async () => {
    // 書込みは一度だけ行われる（N-API は止めない）。停止は、その後の確認で成功を返さないことで効く（D14）。
    const { binding, sessionWorkMain } = makeBinding({
      assertLive: () => {
        throw new Error("MASTRA_TURN_STOPPED");
      },
    });
    await expect(
      binding.execute(
        {
          action: "raise_expects_write",
          taskId: "task-1",
          expectedTaskVersion: 0,
        },
        context(),
      ),
    ).rejects.toThrow("MASTRA_TURN_STOPPED");
    expect(writePayloads(sessionWorkMain)).toHaveLength(1);
  });

  it("fails closed when the bridge is absent from the backend", async () => {
    const binding = createSessionPlanUpdateBinding({
      backend: {},
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => undefined,
      assertLive: () => undefined,
      countTokens: () => 1,
      maxCallsPerTurn: 10,
    });
    await expect(
      binding.execute(
        {
          action: "raise_expects_write",
          taskId: "task-1",
          expectedTaskVersion: 0,
        },
        context(),
      ),
    ).rejects.toThrow("SESSION_PLAN_BACKEND_UNAVAILABLE");
  });

  it("issues random UUIDs for plan and task ids when no issuer is injected", async () => {
    const sessionWorkMain = vi.fn(async (payload: unknown) =>
      (payload as { op: string }).op === "read_plan" ? "null" : "null",
    );
    const binding = createSessionPlanUpdateBinding({
      backend: { sessionWorkMain },
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority: async () => undefined,
      assertLive: () => undefined,
      countTokens: () => 1,
      maxCallsPerTurn: 10,
    });
    const result = await binding.execute(
      { action: "add_tasks", tasks: [{ title: "A", expectsWrite: false }] },
      context(),
    );
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const [write] = writePayloads(sessionWorkMain) as {
      update: { planId: string; tasks: { taskId: string }[] };
    }[];
    expect(write?.update.planId).toMatch(uuid);
    expect(write?.update.tasks[0]?.taskId).toMatch(uuid);
    expect(JSON.parse(result.text).taskIds).toEqual([
      write?.update.tasks[0]?.taskId,
    ]);
  });

  it("sends an agent's done request as review, so only the author can complete a task", async () => {
    const { binding, sessionWorkMain } = makeBinding({
      active: plan(1, "in_progress"),
    });
    const result = await binding.execute(
      {
        action: "set_task_status",
        taskId: "task-1",
        expectedTaskVersion: 1,
        status: "done",
      },
      context(),
    );
    expect(JSON.parse(result.text)).toEqual({ ok: true });
    const [write] = writePayloads(sessionWorkMain);
    expect(write).toMatchObject({
      op: "set_task_status_agent",
      status: "review",
    });
  });

  it.each(["ready", "in_progress", "blocked", "review", "cancelled"])(
    "keeps the status %s that an agent sends unchanged",
    async (status) => {
      const { binding, sessionWorkMain } = makeBinding({
        active: plan(1, "in_progress"),
      });
      await binding.execute(
        {
          action: "set_task_status",
          taskId: "task-1",
          expectedTaskVersion: 1,
          status,
        },
        context(),
      );
      const [write] = writePayloads(sessionWorkMain);
      expect(write).toMatchObject({ op: "set_task_status_agent", status });
    },
  );

  it("rejects a scope that is not an identifier when it is created", () => {
    expect(() =>
      createSessionPlanUpdateBinding({
        backend: { sessionWorkMain: vi.fn(async () => "null") },
        projectId: "",
        chatSessionId: "chat-1",
        assertAuthority: async () => undefined,
        assertLive: () => undefined,
        countTokens: () => 1,
        maxCallsPerTurn: 10,
      }),
    ).toThrow("SESSION_PLAN_SCOPE_INVALID");
  });
});

describe("sameResponseDoneRefusals (受入れ 7)", () => {
  const propose = { name: "propose_scene_body", args: {} };
  const done = {
    name: SESSION_PLAN_UPDATE_TOOL_NAME,
    args: { action: "set_task_status", status: "done" },
  };

  it("refuses a done that comes with a scene proposal in the same response", () => {
    expect(sameResponseDoneRefusals([propose, done])).toEqual([1]);
  });

  it("refuses a done beside a setting proposal too (the conservative reading)", () => {
    expect(
      sameResponseDoneRefusals([
        { name: "propose_setting_change", args: {} },
        done,
      ]),
    ).toEqual([1]);
  });

  it("allows a done when the response has no proposal", () => {
    expect(sameResponseDoneRefusals([done])).toEqual([]);
  });

  it("leaves other statuses beside a proposal alone", () => {
    expect(
      sameResponseDoneRefusals([
        propose,
        {
          name: SESSION_PLAN_UPDATE_TOOL_NAME,
          args: { action: "set_task_status", status: "review" },
        },
      ]),
    ).toEqual([]);
  });

  it("refuses every done in the response, and only the done calls", () => {
    expect(
      sameResponseDoneRefusals([
        propose,
        done,
        { name: "get_scene", args: {} },
        done,
      ]),
    ).toEqual([1, 3]);
  });

  it("names exactly the three proposal tools", () => {
    expect([...SESSION_PLAN_PROPOSAL_TOOL_NAMES].sort()).toEqual([
      "propose_scene_body",
      "propose_setting_change",
      "show_figure",
      "show_page",
    ]);
  });

  it("derives the same names from the manifest: effect stage, or a propose_ name (D55)", () => {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, "../../../agent-tool-manifest.json"),
        "utf8",
      ),
    ) as { tools: { name: string; effect: string }[] };
    const derived = manifest.tools
      .filter(
        (tool) => tool.effect === "stage" || tool.name.startsWith("propose_"),
      )
      .map((tool) => tool.name)
      .sort();
    expect(derived).toEqual([...SESSION_PLAN_PROPOSAL_TOOL_NAMES].sort());
    expect(
      manifest.tools.find(
        (tool) => tool.name === SESSION_PLAN_LINKED_PROPOSAL_TOOL_NAME,
      )?.effect,
    ).toBe("stage");
  });
});

describe("the plan update is capped per turn (D54)", () => {
  const cancel = {
    action: "set_task_status",
    taskId: "task-1",
    expectedTaskVersion: 0,
    status: "cancelled",
    statusReason: null,
  };

  function cappedBinding(maxCallsPerTurn: number) {
    const sessionWorkMain = vi.fn(async () => "null");
    const assertAuthority = vi.fn(async () => undefined);
    const binding = createSessionPlanUpdateBinding({
      backend: { sessionWorkMain },
      projectId: "novel",
      chatSessionId: "chat-1",
      assertAuthority,
      assertLive: () => undefined,
      countTokens: () => 1,
      maxCallsPerTurn,
    });
    return { binding, sessionWorkMain, assertAuthority };
  }

  it("refuses the call past the cap before the authority check and the backend", async () => {
    const { binding, sessionWorkMain, assertAuthority } = cappedBinding(2);
    await binding.execute(cancel, context());
    await binding.execute(cancel, context());
    await expect(binding.execute(cancel, context())).rejects.toThrow(
      "SESSION_PLAN_LIMIT_EXCEEDED",
    );
    expect(sessionWorkMain).toHaveBeenCalledTimes(2);
    expect(assertAuthority).toHaveBeenCalledTimes(2);
  });

  it("counts the refused calls too, so a repeated cancel stops at the cap", async () => {
    const { binding, sessionWorkMain } = cappedBinding(3);
    const outcomes: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      await binding.execute(cancel, context()).then(
        () => outcomes.push("ok"),
        (error: Error) => outcomes.push(error.message),
      );
    }
    expect(outcomes).toEqual([
      "ok",
      "ok",
      "ok",
      "SESSION_PLAN_LIMIT_EXCEEDED",
      "SESSION_PLAN_LIMIT_EXCEEDED",
    ]);
    expect(sessionWorkMain).toHaveBeenCalledTimes(3);
  });

  it("counts an invalid call as a call, so it uses up the turn's only slot", async () => {
    const { binding, sessionWorkMain } = cappedBinding(1);
    await expect(
      binding.execute({ action: "nope" }, context()),
    ).rejects.toThrow("SESSION_PLAN_INPUT_INVALID");
    await expect(binding.execute(cancel, context())).rejects.toThrow(
      "SESSION_PLAN_LIMIT_EXCEEDED",
    );
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("refuses every call when the turn allows no tool calls", async () => {
    const { binding, sessionWorkMain, assertAuthority } = cappedBinding(0);
    await expect(binding.execute(cancel, context())).rejects.toThrow(
      "SESSION_PLAN_LIMIT_EXCEEDED",
    );
    expect(sessionWorkMain).not.toHaveBeenCalled();
    expect(assertAuthority).not.toHaveBeenCalled();
  });

  it("rejects a cap that is not a non-negative safe integer when it is created", () => {
    for (const maxCallsPerTurn of [
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => cappedBinding(maxCallsPerTurn)).toThrow(
        "SESSION_PLAN_INPUT_INVALID",
      );
    }
  });
});
