import { DrizzleQueryError } from "drizzle-orm/errors";
import { AGENT_READ_FAILURE_MESSAGE } from "@/../electron/shared/agentToolFailure";
import i18next from "i18next";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ensureTokenizer } from "@/features/chat/contextBuilder";
import { loadToolExecutors } from "@/features/chat/agent/toolExecutorsLazy";
import type { ToolResult } from "@/features/chat/agent/agentTypes";
import type { ChatIrUsedIds } from "@/features/chat/agent/chatTurnToolScope";
import { formatAgentLoopToolResult } from "@/features/chat/agent/agentLoopResume";
import {
  runAgentLoop,
  type AgentLoopOptions,
} from "@/features/chat/agent/agentLoop";
import {
  AGENT_TOOLS,
  getResearchSubagentTools,
} from "@/features/chat/agent/toolDefinitions";
import { AGENT_RUN_TOOL_EXPOSURE } from "@/../electron/shared/agentRunToolExposure";
import {
  ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
  alreadyInjectedCodexEntryContent,
} from "@/../electron/shared/readDomain/features/codex/alreadyInjectedEntry";

const gate = vi.hoisted(() => ({ enabled: false, notify: false }));
vi.mock("@/features/chat/agent/chatAgentIrAvailability", () => ({
  get CHAT_AGENT_IR_ENABLED() {
    return gate.enabled;
  },
}));
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return gate.notify;
  },
}));

import { createChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import {
  createAskUserToolHandler,
  createChatResearchSubagentHandler,
  createResearchUsageRecorder,
  createChatTurnToolContext,
  createGuardedExecuteTool,
  withUiOperationLimit,
} from "./chatAgentToolHandlers";

it("records research usage once and ignores zero-request usage", () => {
  const record = vi.fn();
  const report = createResearchUsageRecorder(record, {
    model: "model-at-turn-start",
    provider: "provider-at-turn-start",
    projectId: "project",
    messageId: "assistant-message",
    route: null,
    estimatorFamily: "cjk_heuristic_v1",
    language: "ja",
  });
  const usage = {
    totalTokens: 7,
    tokensIn: 4,
    tokensOut: 3,
    cost: 0.01,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    estimatedInputTokens: 4,
    normalizedActualInputTokens: 4,
    deltaInputTokens: 0,
    requestCount: 1,
  };
  report({ ...usage, requestCount: 0 });
  expect(record).not.toHaveBeenCalled();
  report(usage);
  expect(record).toHaveBeenCalledOnce();
  expect(record).toHaveBeenCalledWith(
    expect.objectContaining({
      model: "model-at-turn-start",
      provider: "provider-at-turn-start",
      surface: "agent",
      projectId: "project",
      traceId: "assistant-message",
      refId: "assistant-message",
      tokensIn: 4,
      tokensOut: 3,
    }),
  );
});

it("正規化した質問を保留を開く前に積み、不正な質問は積まない", () => {
  const checkpoint = vi.fn();
  const set = vi.fn();
  const runtime = createChatUserQuestionRuntime();
  const input = {
    set,
    runtime,
    projectId: "project",
    sceneId: "scene",
    getSessionId: () => "session",
    dismissNote: "回答なし",
    checkpoint,
  };
  const handle = createAskUserToolHandler(input);
  expect(handle("ask_user", "invalid", {})).toMatchObject({
    error: expect.any(String),
  });
  expect(checkpoint).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
  handle("ask_user", "ask", { questions: [{ question: " 質問 " }] });
  expect(checkpoint).toHaveBeenCalledWith({
    kind: "question",
    toolUseId: "ask",
    spec: set.mock.calls[0][0].pendingUserQuestionBySession.get("session").spec,
  });
  expect(checkpoint.mock.invocationCallOrder[0]).toBeLessThan(
    set.mock.invocationCallOrder[0],
  );
});

it("UI 操作の試行だけを数え、上限を超えた試行も含める", async () => {
  const execute = vi.fn(async (name: string, id: string) => result(name, id));
  const guarded = withUiOperationLimit(execute);
  await guarded("search_codex", "read");
  expect(guarded.attempts()).toBe(0);
  for (let index = 0; index < 11; index++) {
    await guarded("run_app_command", String(index));
  }
  expect(guarded.attempts()).toBe(11);
  expect(execute).toHaveBeenCalledTimes(11);
});

type ExecuteTool = Parameters<
  typeof createChatTurnToolContext
>[0]["executeTool"];
type ExecuteReadOnlyTool = Parameters<
  typeof createChatTurnToolContext
>[0]["executeReadOnlyTool"];

function result(name: string, toolCallId: string): ToolResult {
  return { toolCallId, name, content: {}, summary: name, tokensUsed: 0 };
}

describe("createChatResearchSubagentHandler", () => {
  // tokenizer の初期化と runAgentLoopLazy が初回に読む道具の変換だけで、混雑時は試験の 15 秒を超え得る。
  beforeAll(async () => {
    await Promise.all([ensureTokenizer(), loadToolExecutors()]);
  }, 30_000);
  type Options = Parameters<typeof createChatResearchSubagentHandler>[0];
  function setup(sceneOrigin?: Options["research"]["sceneOrigin"]) {
    const send = vi.fn<Options["sendAgentMessage"]>().mockResolvedValue({
      blocks: [{ type: "text", content: "findings" }],
      stopReason: "end_turn",
    });
    const read = vi.fn<ExecuteReadOnlyTool>(async (name, id) =>
      result(name, id),
    );
    const set = vi.fn<Options["set"]>();
    const createTurn = (executeReadOnlyTool: ExecuteReadOnlyTool = read) =>
      createChatResearchSubagentHandler({
        set,
        sendAgentMessage: send,
        research: sceneOrigin
          ? createChatTurnToolContext({
              executeTool: vi.fn(),
              executeReadOnlyTool,
              enabled: false,
              projectId: "project",
              workspacePath: null,
              sceneOrigin,
              tokenBudget: 8_000,
              assertTurnAuthority: () => {},
            }).research
          : {
              executeReadOnlyTool,
              sceneOrigin: { activeSceneId: null, effectiveSceneId: null },
            },
        recordAiUsage: vi.fn(),
        assertTurnAuthority: () => {},
        isCurrentTurn: () => true,
        shouldAbortTurn: () => false,
        signal: new AbortController().signal,
        getParentAuditExecutionId: () => "parent-send",
        resolveTransportOverride: () => ({}),
        turnRoute: null,
        turnProjectId: "project",
        operationId: "turn",
        assistantMessageId: "assistant",
        projectLanguage: "ja",
        model: "test-model",
        provider: "test-provider",
        usageRoute: null,
        tokenEstimatorFamily: "o200k_base",
        apiVariant: null,
        thinkingParams: {},
        tokenBudget: 8_000,
        parentMaxToolCalls: 10,
        systemPrompt: "Research",
        limitMessage: "Summarize",
      });
    return { createTurn, send, read, set };
  }

  afterEach(() => {
    gate.notify = false;
  });

  it("通知時だけ子の露出を束ね、子と親がモデルに返す本文は変えない", async () => {
    const exposure = ["a", "b"].map((entryId) => ({
      entryId,
      entryVersion: 1,
      released: false,
      appliedPhases: [],
    }));
    async function research(notify: boolean) {
      gate.notify = notify;
      const { createTurn, read, send } = setup();
      send.mockResolvedValueOnce({
        blocks: [
          { type: "tool_use", name: "search_codex", id: "a", input: {} },
          { type: "tool_use", name: "list_events", id: "b", input: {} },
        ],
        stopReason: "tool_use",
      });
      read.mockImplementation(async (name, id, _params, context) => ({
        ...result(name, id),
        content: { id },
        ...(context?.includeSourceBasis && {
          exposure: exposure.filter((item) => item.entryId === id),
          sourceBasis: [],
        }),
      }));
      const parent = await createTurn()("run_research", "child", {
        task: "調査",
      });
      expect(read).toHaveBeenCalledTimes(2);
      for (const [, , , context] of read.mock.calls) {
        expect(context).toStrictEqual({
          resultTokenCap: 1_000,
          ...(notify && { includeSourceBasis: true }),
        });
      }
      const messages = send.mock.calls[1]![0].filter(
        (message) => message.role === "tool_result",
      );
      expect(messages.map((message) => message.content)).toEqual([
        '{"id":"a"}',
        '{"id":"b"}',
      ]);
      return { parent, messages };
    }
    const plain = await research(false);
    const recorded = await research(true);
    expect(plain.parent).not.toHaveProperty("exposure");
    expect(recorded.parent).toStrictEqual({ ...plain.parent, exposure });
    expect(recorded.parent).not.toHaveProperty("sourceBasis");
    expect(recorded.messages).toStrictEqual(plain.messages);
  }, 15_000);

  it("場面で解除された子の読みは再開の起点が異なるときだけ露出欄を省く", async () => {
    const exposure = [
      {
        entryId: "entry",
        entryVersion: 2,
        released: true,
        appliedPhases: [{ phaseId: "phase", phaseVersion: 1 }],
      },
    ];
    async function research(effectiveSceneId: string | null) {
      gate.notify = true;
      const { createTurn, read, send } = setup({
        activeSceneId: "scene",
        effectiveSceneId,
      });
      send.mockResolvedValueOnce({
        blocks: [
          { type: "tool_use", name: "search_codex", id: "r", input: {} },
        ],
        stopReason: "tool_use",
      });
      read.mockResolvedValueOnce({ ...result("search_codex", "r"), exposure });
      const parent = await createTurn()("run_research", "child", {
        task: "調査",
      });
      expect(read.mock.calls[0]![3]?.includeSourceBasis).toBe(true);
      expect(parent?.content).toEqual({ findings: "findings", toolCalls: 1 });
      return parent;
    }
    const mismatch = await research(null);
    expect(mismatch).not.toHaveProperty("exposure");
    expect(await research("scene")).toStrictEqual({ ...mismatch, exposure });
  });

  it.each(getResearchSubagentTools())(
    "通知時も codex の子だけに記録を求める（$name）",
    async ({ name }) => {
      gate.notify = true;
      const { createTurn, read, send } = setup();
      send.mockResolvedValueOnce({
        blocks: [{ type: "tool_use", name, id: "read", input: {} }],
        stopReason: "tool_use",
      });
      await createTurn()("run_research", "child", { task: "調査" });
      const table: Readonly<Record<string, string>> = AGENT_RUN_TOOL_EXPOSURE;
      const expected = {
        resultTokenCap: 1_000,
        ...(table[name] === "codex" && { includeSourceBasis: true }),
      };
      expect(read.mock.calls).toStrictEqual([[name, "read", {}, expected]]);
    },
  );

  it("子の get_scene は書込み待ち中に改名されても通知の有無でモデルに返す題名を変えない", async ({
    onTestFinished,
  }) => {
    const { db } = await import("@/db/client");
    const writes = await import("@/features/tree/pendingSceneWrites");
    const { executeReadOnlyTool } =
      await import("@/features/chat/agent/toolExecutors");
    const select = vi.spyOn(db, "select");
    const wait = vi.spyOn(writes, "awaitPendingSceneContentWrite");
    onTestFinished(() => {
      select.mockRestore();
      wait.mockRestore();
    });

    async function research(notify: boolean) {
      gate.notify = notify;
      const { createTurn, send } = setup();
      const id = "scene";
      const initial = { id, nodeType: "scene", title: "旧題" };
      const updated = {
        ...initial,
        title: "書込み後の新しい題名",
        version: 2,
        content: "本文",
      };
      let row = initial;
      select.mockReturnValue({
        from: () => ({ where: async () => [row] }),
      } as never);
      wait.mockImplementationOnce(async () => {
        row = updated;
      });
      send.mockResolvedValueOnce({
        blocks: [
          { type: "tool_use", name: "get_scene", id: "read", input: { id } },
        ],
        stopReason: "tool_use",
      });
      const read = vi.fn(executeReadOnlyTool);
      const parent = await createTurn(read)("run_research", "child", {
        task: "調査",
      });
      const message = send.mock.calls[1]![0].find(
        (m) => m.role === "tool_result",
      );
      return { parent, message, result: read.mock.settledResults[0]!.value };
    }
    const plain = await research(false);
    const recorded = await research(true);
    expect(plain.message?.content).toBe(
      '{"id":"scene","title":"旧題","content":"本文"}',
    );
    expect(recorded.message).toStrictEqual(plain.message);
    expect(recorded.result).toStrictEqual(plain.result);
    expect(recorded.parent).toStrictEqual({ ...plain.parent, exposure: [] });
  });

  it("子の search_codex で記録用の版照合だけが失敗したら親の露出を省く", async ({
    onTestFinished,
  }) => {
    const { LEGACY_CODEX_READ_CONTEXT: ctx } =
      await import("@/features/chat/agent/codexReadContext");
    const { executeReadOnlyTool } =
      await import("@/features/chat/agent/toolExecutors");
    const { createCoreReadDb } =
      await import("@/../electron/shared/readDomain/core/readDb");
    const versionReads: unknown[][] = [];
    let stored = "";
    let failVisibility = false;
    const db = createCoreReadDb(async (sql, params) => {
      if (sql.includes('"name"') && sql.includes('"version"')) {
        versionReads.push(params);
        throw new Error("版照合失敗");
      }
      if (!sql.includes('"context_mode"')) throw new Error("想定外の照会");
      if (failVisibility) throw new Error("可視性判定失敗");
      return {
        rows: [
          ["visible", stored, "mentioned", 1],
          ["hidden-id", "", "hidden", 2],
        ],
      };
    });
    const fts = vi.spyOn(ctx.native, "fts").mockResolvedValue([]);
    const spies = [
      vi.spyOn(ctx, "getDb").mockReturnValue(db),
      fts,
      vi.spyOn(ctx.native, "codexSemantic").mockResolvedValue(
        ["visible", "hidden-id"].map((entryId) => ({
          entryId,
          entryName: entryId,
          entryType: "character",
          summary: "",
          score: 1,
        })),
      ),
      vi.spyOn(ctx.codex, "listPhases").mockResolvedValue([]),
    ];
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
    async function research(notify: boolean) {
      gate.notify = notify;
      const { createTurn, send } = setup();
      send.mockResolvedValueOnce({
        blocks: [
          {
            type: "tool_use",
            id: "read",
            name: "search_codex",
            input: { query: "test" },
          },
        ],
        stopReason: "tool_use",
      });
      const read = vi.fn(executeReadOnlyTool);
      const parent = await createTurn(read)("run_research", "child", {
        task: "調査",
      });
      const message = send.mock.calls[1]![0].find(
        (m) => m.role === "tool_result",
      );
      if (message?.isError) {
        expect(read.mock.settledResults[0]!.value.summary).toBe(
          `Error: ${i18next.t("common.error")}`,
        );
      }
      return { parent, message };
    }
    const plain = await research(false);
    expect(versionReads).toHaveLength(0);
    expect(plain.message?.content).toBe(
      '[{"id":"visible","name":"visible","type":"character","summary":""}]',
    );
    const recorded = await research(true);
    expect(versionReads).toEqual([
      expect.arrayContaining(["hidden-id", "visible"]),
    ]);
    expect(recorded.message).toStrictEqual(plain.message);
    expect(recorded.parent).toStrictEqual(plain.parent);
    expect(recorded.parent).not.toHaveProperty("exposure");

    const { unreadableSummary } =
      await import("@/../electron/shared/summaryTestCases");
    stored = unreadableSummary;
    expect((await research(true)).message?.content).toBe(
      '[{"id":"visible","name":"visible","type":"character","summary":"","summary_unreadable":true}]',
    );

    failVisibility = true;
    const failed = await research(true);
    expect(failed.message?.isError).toBe(true);
    expect(failed.message?.content).not.toMatch(
      /hidden-id|visible|select|params/i,
    );
    expect(failed.parent).not.toHaveProperty("exposure");

    fts.mockRejectedValue(new Error("fts unavailable"));
    const unavailable = await research(false);
    expect(unavailable.message?.content).toBe(
      `Error: ${AGENT_READ_FAILURE_MESSAGE}`,
    );
    expect(JSON.stringify(unavailable)).not.toContain("fts unavailable");
    expect(await research(true)).toStrictEqual(unavailable);
  });

  async function ftsFailure() {
    const { IpcInvokeError } = await import("@/lib/tauri");
    return new IpcInvokeError("fts_search", {
      code: "UNKNOWN",
      message:
        "no such column: title in SELECT title FROM codex_fts WHERE id = 'hidden-id' at offset 7",
      retryable: false,
      outcome: "failed",
    });
  }

  it.for(["search_codex", "search_scenes", "search_snippets"])(
    "%s の fts_search が失敗したら親と子の返答を固定の文にする",
    async (name, { onTestFinished }) => {
      const tauri = await import("@/lib/tauri");
      const { executeTool, executeReadOnlyTool } =
        await import("@/features/chat/agent/toolExecutors");
      const failure = await ftsFailure();
      const invoke = vi.spyOn(tauri, "invoke").mockRejectedValue(failure);
      onTestFinished(() => {
        invoke.mockRestore();
      });
      const input = { query: "test" };
      for (const notify of [false, true]) {
        gate.notify = notify;
        const expected = `Error: ${AGENT_READ_FAILURE_MESSAGE}`;
        const parent = await executeTool(name, "read", input, undefined, {
          ...(notify && { includeSourceBasis: true }),
        });
        expect(parent.summary).toBe(`Error: ${i18next.t("common.error")}`);
        const cut = formatAgentLoopToolResult(parent, 4_000, (s) => s.length);
        expect(cut.content).toBe(expected);
        expect(cut.isError).toBe(true);
        expect(JSON.stringify([parent, cut])).not.toMatch(
          /hidden-id|select|params/i,
        );
        const { createTurn, send } = setup();
        send.mockResolvedValueOnce({
          blocks: [{ type: "tool_use", name, id: "read", input }],
          stopReason: "tool_use",
        });
        const read = vi.fn(executeReadOnlyTool);
        await createTurn(read)("run_research", "child", { task: "調査" });
        expect(read.mock.settledResults[0]!.value).toStrictEqual(parent);
        expect(send.mock.calls[1]![0]).toContainEqual({
          role: "tool_result",
          toolUseId: "read",
          content: expected,
          isError: true,
        });
      }
      expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(
        Array(4).fill("fts_search"),
      );
    },
  );

  it.for(["codex_entries", "codex_entry_phases"])(
    "子の list_codex_tags の %s 照会失敗は次の送信で固定の文にする",
    async (table, { onTestFinished }) => {
      const tauri = await import("@/lib/tauri");
      const { executeReadOnlyTool } =
        await import("@/features/chat/agent/toolExecutors");
      const failed: unknown[] = [];
      const invoke = vi
        .spyOn(tauri, "invoke")
        .mockImplementation(async (cmd, args) => {
          const sql = String(args?.sql);
          if (cmd !== "db_execute") throw new Error("想定外の呼出し");
          if (sql.includes('from "codex_tags"')) {
            return {
              rows: [{ id: "tag", name: "タグ", entryId: "hidden-id" }],
            };
          }
          if (sql.includes(`from "${table}"`)) {
            failed.push(args?.params);
            throw new Error("照会失敗");
          }
          if (sql.includes('from "codex_entries"')) {
            return {
              rows: [{ id: "hidden-id", summary: "", contextMode: "hidden" }],
            };
          }
          throw new Error("想定外の照会");
        });
      onTestFinished(() => {
        invoke.mockRestore();
      });
      gate.notify = true;
      const { createTurn, send } = setup();
      send.mockResolvedValueOnce({
        blocks: [
          { type: "tool_use", id: "tags", name: "list_codex_tags", input: {} },
        ],
        stopReason: "tool_use",
      });
      const parent = await createTurn(executeReadOnlyTool)(
        "run_research",
        "child",
        { task: "調査" },
      );
      expect(failed).toEqual([expect.arrayContaining(["hidden-id"])]);
      expect(parent?.exposure).toEqual([]);
      const messages = send.mock.calls[1]![0];
      expect(JSON.stringify(messages)).not.toMatch(
        /hidden-id|select|params|照会失敗/i,
      );
      expect(messages.find((m) => m.role === "tool_result")?.content).toBe(
        `Error: ${AGENT_READ_FAILURE_MESSAGE}`,
      );
      expect(messages).toContainEqual({
        role: "tool_result",
        toolUseId: "tags",
        content: `Error: ${AGENT_READ_FAILURE_MESSAGE}`,
        isError: true,
      });
    },
  );

  const failures = [
    {
      kind: "Drizzle",
      create: () =>
        new DrizzleQueryError(
          "select * from codex_entries where id = ?",
          ["hidden-id"],
          new Error("照会失敗"),
        ),
    },
    { kind: "Native", create: ftsFailure },
    { kind: "Error", create: () => new Error("hidden-id") },
  ];
  it.for(
    getResearchSubagentTools().flatMap(({ name }) =>
      failures.map((failure) => ({ name, ...failure })),
    ),
  )(
    "記録指定なしでも親と子の例外を固定の文にする（$name・$kind）",
    async ({ name, create }, { onTestFinished }) => {
      const { executeTool, executeReadOnlyTool } =
        await import("@/features/chat/agent/toolExecutors");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const help = await import("@/features/chat/agent/appHelpTools");
      const failure = await create();
      // 作品を読む道具は共通の project 取得時に、作品を読まない 3 本は実装の入口で同じ例外を投げる。
      const spies = [
        vi.spyOn(useTreeStore, "getState").mockImplementation(() => {
          throw failure;
        }),
        vi.spyOn(help, "getAppHelpIndexTool").mockRejectedValue(failure),
        vi.spyOn(help, "getAppHelpTool").mockRejectedValue(failure),
        vi.spyOn(help, "getUiStateTool").mockRejectedValue(failure),
      ];
      onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
      const params = {
        id: "id",
        query: "q",
        tags: ["tag"],
        sceneId: "s",
        threadId: "t",
      };
      for (const notify of [false, true]) {
        gate.notify = notify;
        for (const dispatch of [executeTool, executeReadOnlyTool]) {
          const result = await dispatch(name, "read", params);
          const cut = formatAgentLoopToolResult(
            result,
            4_000,
            (text) => text.length,
          );
          expect(cut.isError).toBe(true);
          expect(cut.content).toBe(`Error: ${AGENT_READ_FAILURE_MESSAGE}`);
          expect(cut.summary).toBe(`Error: ${i18next.t("common.error")}`);
          expect(JSON.stringify(cut)).not.toMatch(/hidden-id|select|params/i);
        }
      }
    },
  );

  it("list_open_foreshadows の引数の例外は旗に依らず案内の文を返す", async () => {
    const { executeTool, executeReadOnlyTool } =
      await import("@/features/chat/agent/toolExecutors");
    for (const notify of [false, true]) {
      gate.notify = notify;
      for (const dispatch of [executeTool, executeReadOnlyTool]) {
        const result = await dispatch("list_open_foreshadows", "read", {
          includeSettled: "true",
        });
        expect(result.error).toBe("includeSettled must be a boolean");
      }
    }
  });

  it("文字列・ラップ済み・文字列化できない例外も固定の文にする", async ({
    onTestFinished,
  }) => {
    const { executeReadOnlyTool } =
      await import("@/features/chat/agent/toolExecutors");
    const { useTreeStore } = await import("@/features/tree/treeStore");
    const state = vi.spyOn(useTreeStore, "getState");
    onTestFinished(() => {
      state.mockRestore();
    });
    const cause = new DrizzleQueryError(
      "select ?",
      ["hidden-id"],
      new Error("照会失敗"),
    );
    for (const failure of [
      cause.message,
      new Error("hidden-id", { cause }),
      Object.assign(new Error("hidden-id"), { sql: "select ?" }),
      Object.create(null),
    ]) {
      state.mockImplementation(() => {
        throw failure;
      });
      for (const notify of [false, true]) {
        gate.notify = notify;
        const result = await executeReadOnlyTool("list_chapters", "read", {});
        expect(result.error).toBe(AGENT_READ_FAILURE_MESSAGE);
        expect(result.summary).toBe(`Error: ${i18next.t("common.error")}`);
        expect(JSON.stringify(result)).not.toMatch(
          /hidden-id|select|照会失敗/i,
        );
      }
    }
  });

  it("子のループが実行前に拒否した未知の名前も不完全とする", async () => {
    gate.notify = true;
    const { createTurn, read, send } = setup();
    send.mockResolvedValueOnce({
      blocks: [{ type: "tool_use", name: "unknown", id: "x", input: {} }],
      stopReason: "tool_use",
    });
    const parent = await createTurn()("run_research", "child", {
      task: "調査",
    });
    expect(read).not.toHaveBeenCalled();
    expect(parent).not.toHaveProperty("exposure");
  });

  it("読みなしの露出は空配列、子のループが失敗したら欄なし", async () => {
    gate.notify = true;
    const { createTurn, send } = setup();
    const run = createTurn();
    const task = { task: "調査" };
    expect(await run("run_research", "empty", task)).toHaveProperty(
      "exposure",
      [],
    );
    send.mockRejectedValueOnce(new Error("送信失敗"));
    const failed = await run("run_research", "failed", task);
    expect(failed?.error).toBe(AGENT_READ_FAILURE_MESSAGE);
    expect(failed?.summary).toBe(`Error: ${i18next.t("common.error")}`);
    expect(JSON.stringify(failed)).not.toContain("送信失敗");
    expect(failed).not.toHaveProperty("exposure");
  });

  it.for(["送信", "監査保存"])(
    "run_research 自身の%s失敗は親の記録と次の送信で固定の文にする",
    async (source, { onTestFinished }) => {
      const audit = await import("@/features/ai-audit/api");
      const { sendAgentMessage } = await import("@/features/chat/chatApi");
      const failure = new DrizzleQueryError(
        "insert into audit values (?)",
        ["hidden-id"],
        new Error("保存失敗"),
      );
      const begin = vi
        .spyOn(audit, "beginAiAuditExecution")
        .mockRejectedValue(failure);
      onTestFinished(() => {
        begin.mockRestore();
      });
      for (const notify of [false, true]) {
        gate.notify = notify;
        const { createTurn, send } = setup();
        if (source === "監査保存")
          send.mockImplementationOnce(sendAgentMessage);
        else send.mockRejectedValueOnce(failure.message);
        const run = createTurn();
        const executeTool = vi.fn<AgentLoopOptions["executeTool"]>(
          (name, id, params) => run(name, id, params)!,
        );
        const sendToLLM = vi
          .fn<AgentLoopOptions["sendToLLM"]>()
          .mockResolvedValueOnce({
            blocks: [
              {
                type: "tool_use",
                name: "run_research",
                id: "child",
                input: { task: "調査" },
              },
            ],
            stopReason: "tool_use",
          })
          .mockResolvedValueOnce({ blocks: [], stopReason: "end_turn" });
        const parent = await runAgentLoop({
          messages: [],
          tools: AGENT_TOOLS,
          tokenBudget: 8_000,
          sendToLLM,
          executeTool,
          onProgress: vi.fn(),
          onTextChunk: vi.fn(),
          callLimitMessage: "",
          tokenBudgetMessage: "",
        });
        const error = AGENT_READ_FAILURE_MESSAGE;
        const summary = `Error: ${i18next.t("common.error")}`;
        const result = executeTool.mock.settledResults[0]!.value;
        const messages = sendToLLM.mock.calls[1]![0];
        expect(result).toMatchObject({
          content: null,
          error,
          summary,
          tokensUsed: 0,
        });
        expect(result).not.toHaveProperty("exposure");
        expect(parent.toolCallRecords[0]?.resultSummary).toBe(summary);
        expect(messages).toContainEqual({
          role: "tool_result",
          toolUseId: "child",
          content: `Error: ${error}`,
          isError: true,
        });
        expect(result.error).toBe(AGENT_READ_FAILURE_MESSAGE);
        expect(result.summary).toBe(summary);
        expect(messages.find((m) => m.role === "tool_result")?.content).toBe(
          `Error: ${AGENT_READ_FAILURE_MESSAGE}`,
        );
        expect(JSON.stringify([result, messages])).not.toContain(
          failure.message,
        );
        expect(JSON.stringify([result, messages])).not.toMatch(
          /hidden-id|insert into|params/i,
        );
      }
      expect(begin).toHaveBeenCalledTimes(source === "監査保存" ? 2 : 0);
    },
  );

  it("starts at most four research children per parent turn", async () => {
    const { createTurn, send } = setup();
    const run = createTurn();
    const task = { task: "Find references" };
    for (let i = 0; i < 4; i++) {
      expect((await run("run_research", `child-${i}`, task))?.content).toEqual({
        findings: "findings",
        toolCalls: 0,
      });
    }
    const refused = await run("run_research", "fifth", task);
    expect(refused?.error).toContain("limit reached");
    expect(send).toHaveBeenCalledTimes(4);
    expect(run.callCount()).toBe(4);

    const nextTurn = createTurn();
    expect((await nextTurn("run_research", "next", task))?.content).toEqual({
      findings: "findings",
      toolCalls: 0,
    });
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("runs a read in the child budget and links the reply to the child send when nesting is refused", async () => {
    const { createTurn, send, read, set } = setup();
    send.mockResolvedValueOnce({
      blocks: [
        { type: "tool_use", name: "list_chapters", id: "read", input: {} },
        {
          type: "tool_use",
          name: "run_research",
          id: "nested",
          input: { task: "More" },
        },
      ],
      stopReason: "tool_use",
    });
    await createTurn()("run_research", "child", { task: "Find references" });

    expect(read).toHaveBeenCalledExactlyOnceWith(
      "list_chapters",
      "read",
      {},
      {
        resultTokenCap: 1_000,
      },
    );
    expect(set).toHaveBeenCalledWith({
      subAgentProgress: expect.objectContaining({
        maxCalls: 5,
        tokenBudget: 4_000,
      }),
    });
    expect(send).toHaveBeenCalledTimes(2);
    const [[, , first], [messages, , second]] = send.mock.calls;
    expect(messages).toContainEqual(
      expect.objectContaining({
        role: "tool_result",
        toolUseId: "nested",
        isError: true,
      }),
    );
    expect(first).toMatchObject({
      pathId: "agent_research_subagent",
      parentExecutionId: "parent-send",
      executionId: expect.any(String),
    });
    expect(second.parentExecutionId).toBe(first.executionId);
    expect(second.executionId).not.toBe(first.executionId);
  });

  it("forwards the child's result cap and the pinned scene to a chronicle read", async () => {
    const { createTurn, read, send } = setup({
      activeSceneId: "scene",
      effectiveSceneId: "scene",
    });
    send.mockResolvedValueOnce({
      blocks: [
        { type: "tool_use", name: "list_events", id: "events", input: {} },
      ],
      stopReason: "tool_use",
    });
    await createTurn()("run_research", "child", {
      task: "Read the chronicle",
    });

    expect(read).toHaveBeenCalledExactlyOnceWith(
      "list_events",
      "events",
      {},
      {
        resultTokenCap: 1_000,
        currentSceneId: "scene",
      },
    );
  });
});

describe("createGuardedExecuteTool", () => {
  function setup(
    overrides: {
      authorityThrows?: boolean;
      beforeFails?: boolean;
      visible?: boolean;
    } = {},
  ) {
    const calls: string[] = [];
    const executeTool = vi.fn<ExecuteTool>(async (name, id) => {
      calls.push("executeTool");
      return result(name, id);
    });
    const assertTurnAuthority = vi.fn(() => {
      calls.push("authority");
      if (overrides.authorityThrows) throw new Error("turn changed");
    });
    const handleAskUserTool = vi.fn((name: string, id: string) => {
      calls.push("askUser");
      return name === "ask_user" ? result(name, id) : null;
    });
    const runResearchSubagent = vi.fn((name: string, id: string) => {
      calls.push("research");
      return name === "run_research" ? Promise.resolve(result(name, id)) : null;
    });
    const beforeExecute = vi.fn(
      async (name: string, id: string, authorized: boolean) => {
        calls.push(`before:${authorized}`);
        return overrides.beforeFails
          ? { ...result(name, id), summary: "reservation failed" }
          : null;
      },
    );
    const guarded = createGuardedExecuteTool({
      executeTool,
      assertTurnAuthority,
      handleAskUserTool,
      runResearchSubagent,
      beforeExecute,
      isSessionVisible: () => overrides.visible !== false,
      fullyInjectedIds: new Set(["injected-1"]),
      chatMessageId: "assistant-1",
    });
    return {
      calls,
      executeTool,
      assertTurnAuthority,
      handleAskUserTool,
      runResearchSubagent,
      beforeExecute,
      guarded,
    };
  }

  it.each(["run_app_command", "apply_layout_preset"])(
    "裏の会話から %s は実行できない",
    async (name) => {
      const s = setup({ visible: false });
      const out = await s.guarded(name, "t1", {});
      expect(s.executeTool).not.toHaveBeenCalled();
      expect(out.error).toBe(`Tool not available this turn: ${name}`);
    },
  );

  it("checks the turn authority before anything else", async () => {
    const s = setup({ authorityThrows: true });
    await expect(s.guarded("search_events", "t1", {})).rejects.toThrow(
      "turn changed",
    );
    expect(s.calls).toEqual(["authority"]);
  });

  it("answers ask_user itself", async () => {
    const s = setup();
    const out = await s.guarded("ask_user", "t1", {});
    expect(out.name).toBe("ask_user");
    expect(s.runResearchSubagent).not.toHaveBeenCalled();
    expect(s.executeTool).not.toHaveBeenCalled();
  });

  it("answers run_research itself", async () => {
    const s = setup();
    const out = await s.guarded("run_research", "t1", { task: "x" });
    expect(out.name).toBe("run_research");
    expect(s.executeTool).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "注入済みの結果は通知が有効なときだけ空の露出を載せる（%s）",
    async (notify) => {
      gate.notify = notify;
      try {
        const s = setup();
        const out = await s.guarded("get_codex_entry", "t1", {
          id: "injected-1",
        });
        // Main の Mastra の応答と同じ本文に揃える。
        expect(out.content).toEqual(
          alreadyInjectedCodexEntryContent("injected-1"),
        );
        expect(out.summary).toBe(ALREADY_INJECTED_CODEX_ENTRY_SUMMARY);
        expect(s.executeTool).not.toHaveBeenCalled();
        const cut = formatAgentLoopToolResult(
          out,
          20_000,
          (text) => text.length,
        );
        if (notify) expect(cut.exposure).toEqual([]);
        else expect(cut).not.toHaveProperty("exposure");
      } finally {
        gate.notify = false;
      }
    },
  );

  it("runs beforeExecute only for a call that reaches executeTool, right before it (#940)", async () => {
    const s = setup();
    await s.guarded("ask_user", "t1", {});
    await s.guarded("run_research", "t2", { task: "x" });
    await s.guarded("get_codex_entry", "t3", { id: "injected-1" });
    expect(s.beforeExecute).not.toHaveBeenCalled();
    s.calls.length = 0;
    await s.guarded("search_events", "t4", {}, { projectId: "p1" } as never);
    expect(s.calls).toEqual([
      "authority",
      "askUser",
      "research",
      "before:true",
      "executeTool",
    ]);
    expect(s.beforeExecute).toHaveBeenLastCalledWith(
      "search_events",
      "t4",
      true,
    );
  });

  it("returns the beforeExecute failure without running the tool (#940)", async () => {
    const s = setup({ beforeFails: true });
    const out = await s.guarded("search_events", "t1", {});
    expect(out.summary).toBe("reservation failed");
    expect(s.beforeExecute).toHaveBeenLastCalledWith(
      "search_events",
      "t1",
      false,
    );
    expect(s.executeTool).not.toHaveBeenCalled();
  });

  it("passes any other call to executeTool, with the chat message id in the authorization", async () => {
    const s = setup();
    await s.guarded("get_codex_entry", "t1", { id: "other" });
    expect(s.executeTool).toHaveBeenLastCalledWith("get_codex_entry", "t1", {
      id: "other",
    });
    const authorization = { projectId: "p1" } as never;
    await s.guarded("search_events", "t2", {}, authorization);
    expect(s.executeTool).toHaveBeenLastCalledWith(
      "search_events",
      "t2",
      {},
      {
        projectId: "p1",
        chatMessageId: "assistant-1",
      },
    );
  });
});

describe("createChatTurnToolContext", () => {
  const executeTool = vi.fn<ExecuteTool>(async (name, id) => result(name, id));
  const executeReadOnlyTool = vi.fn<ExecuteReadOnlyTool>(async (name, id) =>
    result(name, id),
  );
  const assertTurnAuthority = vi.fn();
  const input = {
    executeTool,
    executeReadOnlyTool,
    enabled: true,
    projectId: "p1",
    workspacePath: "/w" as string | null,
    sceneOrigin: { activeSceneId: "scene-1", effectiveSceneId: "scene-1" },
    tokenBudget: 8_000,
    assertTurnAuthority,
  };

  beforeEach(() => {
    gate.enabled = false;
    gate.notify = false;
    vi.clearAllMocks();
  });

  it.each([false, true])(
    "通知時は主の版を求め、子は明示された記録指定を転送する（IR: %s）",
    async (irEnabled) => {
      gate.enabled = irEnabled;
      gate.notify = true;
      const context = createChatTurnToolContext(input);
      await context.executeTool("get_scene", "t1", {});
      await context.research.executeReadOnlyTool("get_scene", "t2", {});
      expect(executeTool.mock.calls[0]![4]).toHaveProperty(
        "includeSourceBasis",
        true,
      );
      expect(executeReadOnlyTool.mock.calls[0]![3]).not.toHaveProperty(
        "includeSourceBasis",
      );
      await context.research.executeReadOnlyTool(
        "list_events",
        "t3",
        {},
        {
          resultTokenCap: 1_000,
          includeSourceBasis: true,
        },
      );
      expect(executeReadOnlyTool.mock.calls[1]![3]).toMatchObject({
        currentSceneId: "scene-1",
        resultTokenCap: 1_000,
        includeSourceBasis: true,
      });
    },
  );

  it("passes the pinned scene and the parent's result cap while the IR gate is false", async () => {
    const turn = { ...input };
    const context = createChatTurnToolContext(turn);
    turn.sceneOrigin = {
      activeSceneId: "scene-2",
      effectiveSceneId: "scene-2",
    };
    expect(context.research.sceneOrigin).toEqual(input.sceneOrigin);
    await context.executeTool("search_events", "t1", {});
    await context.research.executeReadOnlyTool("search_events", "t2", {});
    expect(executeTool.mock.calls[0]![4]).toEqual({
      currentSceneId: "scene-1",
      resultTokenCap: 2_000,
    });
    expect(executeReadOnlyTool.mock.calls[0]![3]).toEqual({
      currentSceneId: "scene-1",
    });
    const record = { params: {} } as { params: object; usedIds?: unknown };
    context.attachUsedIds(record as never);
    expect(record.usedIds).toBeUndefined();
    expect(context.irCounts()).toEqual({ calls: 0, chars: 0 });
  });

  it("keeps the saved IR counts while the IR gate is closed", async () => {
    const initialIrCounts = { calls: 3, chars: 40 };
    const context = createChatTurnToolContext({ ...input, initialIrCounts });
    await context.executeTool("search_events", "t1", {});
    expect(executeTool.mock.calls[0]![4]).not.toHaveProperty("ir");
    expect(context.irCounts()).toEqual(initialIrCounts);
  });

  it("passes the pinned scene and the parent's result cap for other sends", async () => {
    gate.enabled = true;
    const context = createChatTurnToolContext({ ...input, enabled: false });
    await context.executeTool("search_events", "t1", {});
    await context.research.executeReadOnlyTool("search_events", "t2", {});
    expect(executeTool.mock.calls[0]![4]).toEqual({
      currentSceneId: "scene-1",
      resultTokenCap: 2_000,
    });
    expect(executeReadOnlyTool.mock.calls[0]![3]).toEqual({
      currentSceneId: "scene-1",
    });
  });

  it("binds scope and ir to the main agent, and the scope only to the sub-agent", async () => {
    gate.enabled = true;
    const context = createChatTurnToolContext(input);
    expect(context.executeTool).not.toBe(executeTool);
    const params = { query: "q" };
    const authorization = { projectId: "p1" } as never;
    await context.executeTool("search_events", "t1", params, authorization);
    const [, , , auth, main] = executeTool.mock.calls[0]!;
    expect(auth).toBe(authorization);
    expect(main).not.toHaveProperty("includeSourceBasis");
    expect(main?.currentSceneId).toBe("scene-1");
    expect(main?.resultTokenCap).toBe(2_000);
    expect(main?.scope).toEqual({ projectId: "p1", currentSceneId: "scene-1" });
    expect(main?.ir).toMatchObject({
      workspacePath: "/w",
      tokenCap: 2_000,
      counter: { chars: 0 },
      assertCurrent: assertTurnAuthority,
    });

    await context.research.executeReadOnlyTool("search_events", "t2", params);
    const sub = executeReadOnlyTool.mock.calls[0]![3];
    expect(sub).toEqual({
      currentSceneId: "scene-1",
      scope: { projectId: "p1", currentSceneId: "scene-1" },
    });
    expect(Object.keys(sub!)).toEqual(["currentSceneId", "scope"]);
  });

  it("normalizes an empty Scene id to null and floors the cap at 1 token", async () => {
    gate.enabled = true;
    const context = createChatTurnToolContext({
      ...input,
      sceneOrigin: { activeSceneId: "", effectiveSceneId: null },
      workspacePath: null,
      tokenBudget: 3,
    });
    await context.executeTool("search_events", "t1", {});
    const main = executeTool.mock.calls[0]![4];
    expect(main?.currentSceneId).toBeNull();
    expect(main?.resultTokenCap).toBe(1);
    expect(main?.scope?.currentSceneId).toBeNull();
    expect(main?.ir?.workspacePath).toBeNull();
    expect(main?.ir?.tokenCap).toBe(1);
  });

  it("gives every turn its own counter", async () => {
    gate.enabled = true;
    const a = createChatTurnToolContext(input);
    const b = createChatTurnToolContext(input);
    await a.executeTool("search_events", "t1", {});
    await b.executeTool("search_events", "t1", {});
    const irA = executeTool.mock.calls[0]![4]!.ir!;
    const irB = executeTool.mock.calls[1]![4]!.ir!;
    expect(irA.counter).not.toBe(irB.counter);
    irA.counter.calls = 1;
    irA.counter.chars = 20;
    const captured = a.irCounts();
    irA.counter.chars += 5;
    expect(captured).toEqual({ calls: 1, chars: 20 });
    expect(a.irCounts()).toEqual({ calls: 1, chars: 25 });
    expect(b.irCounts()).toEqual({ calls: 0, chars: 0 });
  });

  it("copies usedIds onto the record of the same params object only", async () => {
    gate.enabled = true;
    const context = createChatTurnToolContext(input);
    const params = { query: "q" };
    await context.executeTool("search_events", "t1", params);
    const ir = executeTool.mock.calls[0]![4]!.ir!;
    ir.noteUsedIds(params, ["rev-1", "rev-2"], ["ev-1"]);

    const other = { params: { query: "q" } } as {
      params: Record<string, unknown>;
      usedIds?: ChatIrUsedIds;
    };
    context.attachUsedIds(other);
    expect(other.usedIds).toBeUndefined();

    const record = { params } as {
      params: Record<string, unknown>;
      usedIds?: ChatIrUsedIds;
    };
    context.attachUsedIds(record);
    expect(record.usedIds).toEqual({
      revisionIds: ["rev-1", "rev-2"],
      eventIds: ["ev-1"],
      generation: null,
    });
  });

  it("the bound sub-agent executor fits the research handler's option type", () => {
    gate.enabled = true;
    const context = createChatTurnToolContext(input);
    const option: Parameters<
      typeof createChatResearchSubagentHandler
    >[0]["research"] = context.research;
    expect(option.executeReadOnlyTool).toBe(
      context.research.executeReadOnlyTool,
    );
    expect(option.sceneOrigin).toEqual(input.sceneOrigin);
  });
});
