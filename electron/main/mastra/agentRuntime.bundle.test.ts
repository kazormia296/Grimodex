// MP-3c (DR-MP3-13, -14, -16, -17): the real Agent, in the real third bundle.
// The bundle is built here (esbuild, from `build.mjs`'s own config for it), so
// the test does not depend on an earlier `build.mjs`. It is read by the real
// lazy loader, and run by the real turn owner with Main's real audit sink.
import fs from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { queryObjects } from "node:v8";

import esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { AiAuditEventInput } from "../../shared/aiAuditEvents.js";
import type { NapiBackendLike } from "../../shared/ipcContract.js";
import {
  parseMastraAgentTurnStartResult,
  type MastraAgentTurnStartRequest,
} from "../../shared/mastraAgentTurnWire.js";
import { M4_READ_TOOL_NAMES } from "../../shared/agentReadToolDefinitions.js";
import { MASTRA_UI_TOOL_NAMES } from "../../shared/mastraUiToolDefinitions.js";
import { MASTRA_AGENT_WRITE_TOOL_NAMES } from "../../shared/mastraWriteToolDefinitions.js";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "../../shared/sessionPlanTools.js";
import { createPerCodePointTokenizer } from "../../shared/mastraRead/tokenizer.testSupport.js";
import {
  createMastraAgentLoader,
  type MastraRoundTripInput,
} from "../mastraAgentLoader.js";
import { createMastraEnvPin } from "../mastraEnv.js";
import { createMastraTurnOwner } from "../mastraTurnOwner.js";
import {
  installNetworkGuard,
  type NetworkGuard,
} from "./agentModel.testSupport.js";
import {
  assertAgentToolsAllowed,
  MASTRA_AGENT_TOOL_ALLOWLIST,
  MastraAgentToolNotAllowedError,
} from "./agentRuntime.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const TURN = "00000000-0000-4000-8000-0000000000a1";

let tmp = "";
let bundleInputs: string[] = [];
let guard: NetworkGuard;
let loader: ReturnType<typeof createMastraAgentLoader>;
const originalEnv = { ...process.env };

beforeAll(async () => {
  const build = (await import(
    pathToFileURL(path.join(repoRoot, "electron", "scripts", "build.mjs")).href
  )) as { bundleConfigs: esbuild.BuildOptions[] };
  const config = build.bundleConfigs[2]!;
  expect(String(config.outfile)).toMatch(/mastra-agent\.cjs$/);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grimodex-mp3c-bundle-"));
  const result = await esbuild.build({
    ...config,
    outfile: path.join(tmp, "mastra-agent.cjs"),
    metafile: true,
    logLevel: "silent",
  });
  bundleInputs = Object.keys(result.metafile.inputs);
  guard = installNetworkGuard();
  // A pin of this test's own: the shared one is the product's, applied by the loader only.
  const pin = createMastraEnvPin();
  loader = createMastraAgentLoader({
    isOpen: () => true,
    applyEnv: () => pin.apply(),
    bundleDir: tmp,
  });
}, 120_000);

afterAll(() => {
  // No outbound connection in the whole file (Rust's send is a fake here).
  expect(guard.external()).toEqual([]);
  guard.restore();
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
});

interface Rig {
  readonly owner: ReturnType<typeof createMastraTurnOwner>;
  readonly sends: unknown[];
  readonly rows: AiAuditEventInput[];
  readonly dbQueries: {
    sql: string;
    params: unknown;
    method: string;
    callerIdentity: unknown;
  }[];
  readonly logs: string[];
  readonly appendProjects: (string | null)[];
  context(): Parameters<ReturnType<typeof createMastraTurnOwner>["start"]>[0];
}

function rig(
  send: (args: unknown) => Promise<string>,
  aiPolicy: unknown = null,
): Rig {
  const sends: unknown[] = [];
  const rows: AiAuditEventInput[] = [];
  const dbQueries: Rig["dbQueries"] = [];
  const logs: string[] = [];
  const appendProjects: (string | null)[] = [];
  const identity = { senderId: 7, workspaceId: "/work/w" };
  const backend = {
    async aiAuditAppendBatch(
      _path: string,
      project: string | null,
      events: unknown,
    ): Promise<string> {
      appendProjects.push(project);
      rows.push(...(events as AiAuditEventInput[]));
      return "{}";
    },
    async dbExecute(
      ...args: Parameters<NapiBackendLike["dbExecute"]>
    ): Promise<string> {
      dbQueries.push({
        sql: args[0],
        params: args[1],
        method: args[2],
        callerIdentity: args[3],
      });
      return JSON.stringify({
        __grimodexDbResultKind: "read",
        rows: [{ ai_policy: aiPolicy }],
      });
    },
    async getAiSettings(): Promise<string> {
      return JSON.stringify({ provider: "anthropic" });
    },
    abortChatStream: async () => true,
    async sendAgentMessage(args: unknown): Promise<string> {
      sends.push(args);
      return send(args);
    },
  } as unknown as NapiBackendLike;
  const owner = createMastraTurnOwner({
    open: true,
    backend,
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "k" },
    profile: {
      restricted: false,
      unavailable: false,
      activating: false,
      isIssuedCallerIdentity: (candidate) => candidate === identity,
    },
    loadRuntime: () => loader.load(),
    loadReadBindings: () => import("../mastraTurnReadBindings.js"),
    appVersion: "0.0.0-test",
    log: (_level, message) => logs.push(message),
  });
  return {
    owner,
    sends,
    rows,
    dbQueries,
    logs,
    appendProjects,
    context: () => ({
      sender: {
        id: 7,
        isDestroyed: () => false,
        on: () => undefined,
        removeListener: () => undefined,
      },
      win: {
        id: 8,
        isDestroyed: () => false,
        webContents: {},
        on: () => undefined,
        removeListener: () => undefined,
      },
      callerIdentity: identity,
    }),
  };
}

const request = (
  extra: Partial<MastraAgentTurnStartRequest> = {},
): MastraAgentTurnStartRequest => ({
  turnId: TURN,
  chatSessionId: "s1",
  writerSessionId: "writer-session-1",
  projectId: "project-1",
  projectLoaded: true,
  currentSceneId: null,
  chatMessageId: "message-1",
  userMessageId: "user-1",
  messages: [
    { role: "system", content: "You write." },
    { role: "user", content: "Continue the scene." },
  ],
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
  fullyInjectedIds: [],
  loop: {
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
    fallbackSystem: "You write.",
  },
  tools: [],
  ...extra,
});

describe("1 往復の Agent", () => {
  const signal = new AbortController().signal;
  const reply = {
    blocks: [{ type: "text" as const, content: "r1" }],
    stopReason: "end_turn",
  };

  function input(mode: MastraRoundTripInput["mode"]): MastraRoundTripInput {
    return {
      mode,
      signal,
      settingsProvider: "openai",
      request: {
        messages: [{ role: "user", content: "u1" }],
        provider: mode === "stream" ? null : "openai",
        model: mode === "stream" ? null : "fixture-model",
        ...(mode === "stream" && { streamId: "stream" }),
        endpointId: null,
        apiVariant: null,
        thinking: null,
        effort: null,
        reasoningEnabled: null,
        reasoningEffort: null,
        auditContext: {
          expectedWorkspacePath: "/workspace",
          projectId: null,
          operationId: "operation",
          executionId: "execution",
          parentExecutionId: null,
          pathId: "fixture",
        },
      },
      send: async () => reply,
    };
  }

  async function exercise(mode: MastraRoundTripInput["mode"]) {
    const runtime = await loader.load();
    const { Agent } = runtime as typeof import("./agentRuntime.js");
    const run = runtime.runRoundTrip;
    expect.assert(run);
    const first = input(mode);
    const second = input(mode);
    const failure = new Error("fixture");
    const send = vi.fn(first.send).mockRejectedValueOnce(failure);
    const call = vi.spyOn(Agent.prototype, mode);
    try {
      await expect(run({ ...first, send })).rejects.toBe(failure);
      await expect(run({ ...second, send })).resolves.toBe(reply);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0][0]).toBe(first.request);
      expect(send.mock.calls[1][0]).toBe(second.request);
      expect(call).toHaveBeenCalledTimes(2);
      const [a, b] = call.mock.contexts;
      expect(a).not.toBe(b);
      for (const agent of [a, b]) {
        expect.assert(agent instanceof Agent);
        expect(agent.hasOwnMemory()).toBe(false);
        expect(await agent.listTools()).toEqual({});
      }
    } finally {
      call.mockRestore();
    }
    return Agent;
  }

  it.each(["generate", "stream"] as const)(
    "%s は回ごとに道具と記憶のない Agent を作り、成功・失敗の後に保持しない",
    async (mode) => {
      const Agent = await exercise(mode);
      // spy と SDK の microtask が持つ参照を外してから、bundle を保持したまま数える。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(queryObjects(Agent, { format: "count" })).toBe(0);
    },
    60_000,
  );

  it.each(["generate", "stream"] as const)(
    "%s は許可されない part を Native に送らず拒む",
    async (mode) => {
      const { runRoundTrip } = await loader.load();
      expect.assert(runRoundTrip);
      let requests = 0;
      const server = createServer((_request, response) => {
        requests++;
        response.end("not reached");
      });
      server.listen(0);
      await once(server, "listening");
      const address = server.address();
      expect(address && typeof address !== "string").toBe(true);
      const url = `http://127.0.0.1:${(address as { port: number }).port}/`;
      const send = vi.fn(async () => reply);
      try {
        for (const messages of [
          [
            {
              role: "user",
              content: [{ type: "file", data: url, mediaType: "image/png" }],
            },
          ],
          [{ role: "user", content: [{ type: "image", image: url }] }],
          [{ role: "assistant", content: [{ type: "file", url }] }],
          [{ role: "assistant", content: [{ type: "image", image: url }] }],
          [{ role: "assistant", content: [{ type: "text", text: "x", url }] }],
          [{ role: "user", content: "x", extra: url }],
        ]) {
          const invalid = {
            ...input(mode),
            request: {
              ...input(mode).request,
              messages,
            } as unknown as MastraRoundTripInput["request"],
            send,
          };
          await expect(runRoundTrip(invalid)).rejects.toThrow(
            "MASTRA_SDK_MESSAGE_INVALID",
          );
        }
        expect(send).not.toHaveBeenCalled();
        expect(requests).toBe(0);
      } finally {
        const closed = once(server, "close");
        server.close();
        await closed;
      }
    },
  );

  it("tool 往復と thinking を SDK 形式に作り直して渡す", async () => {
    const runtime = await loader.load();
    const { runRoundTrip } = runtime;
    const { Agent } = runtime as typeof import("./agentRuntime.js");
    expect.assert(runRoundTrip);
    const call = vi.spyOn(Agent.prototype, "generate");
    const send = vi.fn(async () => reply);
    try {
      await runRoundTrip({
        ...input("generate"),
        request: {
          ...input("generate").request,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: "thinking",
              toolUses: [{ id: "call-1", name: "search", input: { q: "x" } }],
              thinkingBlocks: [{ thinking: "reason", signature: "sig" }],
            },
            {
              role: "tool_result",
              toolUseId: "call-1",
              content: "done",
              isError: false,
            },
          ] as unknown as MastraRoundTripInput["request"]["messages"],
        },
        send,
      });
      expect(call.mock.calls[0]?.[0]).toEqual([
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "thinking" },
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "search",
              input: { q: "x" },
            },
            {
              type: "reasoning",
              text: "reason",
              providerOptions: { grimodex: { signature: "sig" } },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "search",
              output: { type: "text", value: "done" },
            },
          ],
        },
      ]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      call.mockRestore();
    }
  });

  it("送信前の中断では送らない", async () => {
    const { runRoundTrip } = await loader.load();
    expect.assert(runRoundTrip);
    const controller = new AbortController();
    const send = vi.fn();
    const result = runRoundTrip({
      ...input("generate"),
      signal: controller.signal,
      send,
    });
    controller.abort();
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the real Agent in the third bundle", () => {
  it("runs the real send guard against Main's DB policy before audit begin", async () => {
    const r = rig(
      async () => {
        throw new Error("a denied send reached Native");
      },
      JSON.stringify({
        preset: "off",
        toggles: { chat: false, bodyWrite: false, analysis: false },
      }),
    );

    await expect(r.owner.start(r.context(), request())).rejects.toThrow(
      /CANCELLED/,
    );
    expect(r.dbQueries).toEqual([
      {
        sql: "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
        params: ["project-1"],
        method: "get",
        callerIdentity: JSON.stringify({
          senderId: 7,
          workspaceId: "/work/w",
        }),
      },
    ]);
    expect(r.sends).toEqual([]);
    expect(r.rows).toEqual([]);
    expect(r.appendProjects).toEqual([]);
  }, 60_000);

  it("runs one turn: one send of the wire the legacy route sends, the raw response back, and the rows in order", async () => {
    const r = rig(async () =>
      JSON.stringify({
        blocks: [{ type: "text", content: "done" }],
        stopReason: "end_turn",
        inputTokens: 3,
        outputTokens: 4,
      }),
    );
    const result = (await r.owner.start(r.context(), request())) as {
      status: string;
      response: Record<string, unknown>;
    };
    expect(result.status).toBe("completed");
    // Not Mastra's text: the provider's own response, usage fields included.
    expect(result.response).toMatchObject({
      blocks: [{ type: "text", content: "done" }],
      stopReason: "end_turn",
      inputTokens: 3,
      outputTokens: 4,
    });
    expect(r.sends).toHaveLength(1);
    const sent = r.sends[0] as {
      messages: { role: string; content: string }[];
      tools: unknown[];
      provider: string;
      callerIdentity?: unknown;
      auditContext?: { projectId?: unknown };
      chatMessageId?: unknown;
    };
    // MP-4a: the real owner, Agent and adapter carry the wire's project and
    // chat message to the send, and every row is appended to that project.
    expect(sent.auditContext).toMatchObject({ projectId: "project-1" });
    expect(sent.chatMessageId).toBe("message-1");
    expect(r.appendProjects.length).toBeGreaterThan(0);
    expect(new Set(r.appendProjects)).toEqual(new Set(["project-1"]));
    expect(sent.messages).toEqual([
      { role: "system", content: "You write." },
      { role: "user", content: "Continue the scene." },
    ]);
    // Tool 0 and no identity on the wire.
    expect(sent.tools).toEqual([]);
    expect(sent.provider).toBe("anthropic");
    expect(sent).not.toHaveProperty("callerIdentity");
    expect(r.rows.map((row) => row.eventType)).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "response.completed",
      "execution.succeeded",
    ]);
  }, 60_000);

  it.each(["max_tokens", "length"])(
    "carries %s and the partial reply through the start-result wire",
    async (stopReason) => {
      const response = {
        blocks: [{ type: "text", content: "Unfinished reply." }],
        stopReason,
      };
      const r = rig(async () => JSON.stringify(response));
      const result = await r.owner.start(r.context(), request());

      expect(parseMastraAgentTurnStartResult(result)).toMatchObject({
        status: "completed",
        response,
        loopResult: { finalText: "Unfinished reply." },
      });
      expect(r.sends).toHaveLength(1);
    },
    60_000,
  );

  it("a provider failure is not retried: one send, one failed terminal, and no cause text in Mastra's logs", async () => {
    const secret = "SECRET-ORIGIN-TOKEN";
    const consoleSpies = (
      ["log", "info", "warn", "error", "debug"] as const
    ).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    try {
      // A message the default stream-error processor would retry on, with the
      // flag an API-call error carries: neither may make a second send.
      const r = rig(async () => {
        throw Object.assign(new Error(`socket hang up ECONNRESET ${secret}`), {
          isRetryable: true,
        });
      });
      await expect(r.owner.start(r.context(), request())).rejects.toThrow(
        /ECONNRESET/,
      );
      expect(r.sends).toHaveLength(1);
      const failed = r.rows.filter(
        (row) => row.eventType === "execution.failed",
      );
      expect(failed).toHaveLength(1);
      // The cause's own message is recorded (the adapter's wrapper is not).
      expect(JSON.stringify(failed[0]?.payload)).toContain("ECONNRESET");
      expect(failed[0]?.payload).not.toHaveProperty("remoteOutcome");
      expect(
        r.rows.filter((row) => row.eventType === "execution.succeeded"),
      ).toHaveLength(0);
      // Mastra's own logger is the injected one: nothing of the cause reaches it or the console.
      expect(r.logs.join("\n")).not.toContain(secret);
      for (const spy of consoleSpies) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
      }
    } finally {
      for (const spy of consoleSpies) spy.mockRestore();
    }
  }, 60_000);

  it("an error the adapter makes keeps its kind in the failed row although the sink is in another bundle (`instanceof` would not hold)", async () => {
    // Native answers with something that is not a response: the adapter's own error.
    const r = rig(async () => JSON.stringify({ blocks: "not-an-array" }));
    await expect(r.owner.start(r.context(), request())).rejects.toThrow();
    expect(r.sends).toHaveLength(1);
    const failed = r.rows.filter((row) => row.eventType === "execution.failed");
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed[0]?.payload)).toContain(
      '"agentErrorKind":"invalid-response"',
    );
  }, 60_000);

  it("one step only: a response that asks for a tool does not start a second send", async () => {
    const r = rig(async () =>
      JSON.stringify({
        blocks: [
          { type: "tool_use", id: "call_1", name: "get_scene", input: {} },
        ],
        stopReason: "tool_use",
      }),
    );
    await r.owner.start(r.context(), request()).catch(() => undefined);
    expect(r.sends).toHaveLength(1);
  }, 60_000);

  it("the bundle is read once for all turns", async () => {
    const before = loader.loaded;
    expect(before).toBe(true);
  });

  it("the third bundle contains no main ports, DB adapters, Native bindings, or shared read core", () => {
    expect(
      bundleInputs.filter((file) =>
        /electron\/(?:main\/(?:mastraRead|readDomain)|shared\/(?:mastraRead|readDomain)|native\/)/.test(
          file,
        ),
      ),
    ).toEqual([]);
  });
});

describe("the runtime tool allow-list (DR-MP3-14, layer 2)", () => {
  it("matches the M4 and MP-5 shared names, and a tool outside it is refused by name", () => {
    // 手順の読み（get_session_plan）と書込み（update_session_plan）を足した。それ以外の並びは変えない。
    expect([...MASTRA_AGENT_TOOL_ALLOWLIST]).toEqual([
      ...M4_READ_TOOL_NAMES,
      ...MASTRA_UI_TOOL_NAMES,
      SESSION_PLAN_READ_TOOL_NAME,
      SESSION_PLAN_UPDATE_TOOL_NAME,
      ...MASTRA_AGENT_WRITE_TOOL_NAMES,
    ]);
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).toContain("get_session_plan");
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).toContain("update_session_plan");
    expect(
      MASTRA_AGENT_TOOL_ALLOWLIST.some((name) =>
        name.includes("identity_correction"),
      ),
    ).toBe(false);
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).not.toContain(
      "identity_correction_extraction_apply",
    );
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).not.toContain(
      "identity_correction_rule_reapply",
    );
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).not.toContain(
      "narrative_extraction_list_redecidable_proposals",
    );
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).not.toContain(
      "narrative_extraction_reapprove_applied_proposals",
    );
    expect(() =>
      assertAgentToolsAllowed([
        "narrative_extraction_reapprove_applied_proposals",
      ]),
    ).toThrow(MastraAgentToolNotAllowedError);
    expect(() =>
      assertAgentToolsAllowed(["identity_correction_extraction_apply"]),
    ).toThrow(MastraAgentToolNotAllowedError);
    expect(() =>
      assertAgentToolsAllowed(["identity_correction_rule_reapply"]),
    ).toThrow(MastraAgentToolNotAllowedError);
    expect(() => assertAgentToolsAllowed([])).not.toThrow();
    expect(() => assertAgentToolsAllowed(["not_allowed"])).toThrow(
      MastraAgentToolNotAllowedError,
    );
    expect(() => assertAgentToolsAllowed(["a", "b"], ["a"])).toThrow(/: b$/);
    expect(() => assertAgentToolsAllowed(["a"], ["a"])).not.toThrow();
  });
});
