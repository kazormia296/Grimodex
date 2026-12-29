// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type {
  AgentRunCheckpointRequest,
  AgentRunCheckpointResponse,
} from "@/../electron/shared/agentRunCheckpointWire";
import { runAgentLoop } from "@/features/chat/agent/agentLoop";
import { buildAskUserResult } from "@/features/chat/agent/askUser";
import { createAskUserToolHandler } from "./chatAgentToolHandlers";
import { createChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import { parseAgentRunNotifyRequest } from "@/../electron/shared/agentRunLifecycleWire";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import { checkpointAgentRun } from "@/lib/agentRunCheckpointApi";
import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import type { QuestionCut } from "./agentRunCheckpointSend";
import {
  createTurnAgentRun,
  createTurnAgentRunFactory,
} from "./agentRunTurnWiring";

const ipc = vi.hoisted(() => ({
  enabled: false,
  checkpoint:
    vi.fn<
      (
        request: AgentRunCheckpointRequest,
      ) => Promise<AgentRunCheckpointResponse>
    >(),
}));
vi.mock("./agentRunNotifyAvailability", async (original) => {
  const actual =
    await original<typeof import("./agentRunNotifyAvailability")>();
  return {
    get AGENT_RUN_NOTIFY_ENABLED() {
      return ipc.enabled || actual.AGENT_RUN_NOTIFY_ENABLED;
    },
  };
});
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke(command: string, request: AgentRunCheckpointRequest) {
    if (command === "agent_run_checkpoint") return ipc.checkpoint(request);
    throw new Error(command);
  },
}));
vi.mock("@/features/chat/contextBuilder", async (original) => ({
  ...(await original<typeof import("@/features/chat/contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/lib/agentRunCheckpointApi", { spy: true });
vi.mock("@/lib/agentRunNotifyApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: vi.fn(),
}));

const preflight = {
  activeSceneId: "scene",
  effectiveSceneId: "scene",
  userMsg: {
    id: "user",
    sessionId: "session",
    role: "user" as const,
    content: "  作者の発言\n続き  ",
    createdAt: "2026-12-03T00:00:00.000Z",
  },
  assistantMsg: {
    id: "assistant",
    sessionId: "session",
    role: "assistant" as const,
    content: "",
    createdAt: "2026-12-03T00:00:00.001Z",
  },
};
const turn = {
  agentPath: true,
  operationId: "operation",
  projectId: "project",
  chatSessionId: "session",
  preflight,
  commandInstruction: "  命令\n",
  workspacePath: "/workspace",
};
const checkpoint = vi.mocked(checkpointAgentRun);
const emptyExposure = { items: [], unrecorded: false };
const injectionCut = { kind: "injection", ...emptyExposure } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("AgentRun のターン配線", () => {
  beforeEach(() => {
    ipc.enabled = false;
    ipc.checkpoint.mockReset();
    checkpoint.mockReset();
    vi.mocked(toast.error).mockClear();
  });

  it("製品の旗が閉じていれば開始入力を読まず通知もしない", () => {
    const readPreflight = vi.fn(() => preflight);
    const input = Object.defineProperty({ ...turn }, "preflight", {
      get: readPreflight,
    });

    expect(createTurnAgentRun(input)).toBeUndefined();
    expect(readPreflight).not.toHaveBeenCalled();
    expect(notifyAgentRun).not.toHaveBeenCalled();
  });

  it.each([
    ["非 Agent または公開 Web 検索", { agentPath: false }],
    ["セッションなし", { chatSessionId: null }],
    ["ワークスペースなし", { workspacePath: undefined }],
  ] as const)("旗が開いていても %s の回は通知しない", (_, patch) => {
    const notify = vi.fn<typeof notifyAgentRun>().mockResolvedValue("recorded");
    const forTurn = createTurnAgentRunFactory(notify);

    expect(forTurn({ ...turn, ...patch })).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it("関係の道の文も項目の識別子も再開用の開始記録に含めない", async () => {
    const notify = vi.fn<typeof notifyAgentRun>().mockResolvedValue("recorded");
    const relationPath = {
      entryIds: ["entry-a", "entry-b"],
      shownText: "甲と乙は友人。",
    };
    const captured = { ...preflight, preparationSeed: { relationPath } };
    const run = createTurnAgentRunFactory(notify)({
      ...turn,
      preflight: captured,
    })!;
    const options = { mentionedSceneIds: [], relationPath };
    run.captureMentions(options);
    await run.startFor(37000, 16)();
    expect(notify).toHaveBeenCalledOnce();
    expect(JSON.stringify(notify.mock.calls)).not.toMatch(
      /甲と乙|entry-a|entry-b|relationPath/,
    );
  });

  it("捕捉した文脈とループ上限を、有効な開始要求として一度だけ送る", async () => {
    const notify = vi.fn<typeof notifyAgentRun>().mockResolvedValue("recorded");
    const forTurn = createTurnAgentRunFactory(notify);
    const first = forTurn(turn)!;
    const second = forTurn({
      ...turn,
      preflight: { ...preflight, activeSceneId: "", effectiveSceneId: "" },
      commandInstruction: undefined,
      workspacePath: "/next-workspace",
      operationId: "second",
    })!;
    const options = {
      mentionedSceneIds: ["mentioned-scene"],
      mentionedCodexIds: ["mentioned-codex"],
    };
    const mentions = first.captureMentions(options);
    expect(mentions).toEqual(options);
    expect(mentions.mentionedSceneIds).not.toBe(options.mentionedSceneIds);
    expect(mentions.mentionedCodexIds).not.toBe(options.mentionedCodexIds);
    options.mentionedSceneIds.push("later-scene");
    options.mentionedCodexIds.push("later-codex");
    const startFirst = first.startFor(37_000, 16);
    const startSecond = second.startFor(82_000, 25);
    expect(first.recorded()).toBe(false);
    expect(notify).not.toHaveBeenCalled();

    await Promise.all([
      startFirst(
        { model: "model", provider: "configured" },
        {
          provider: "resolved",
          resolvedEndpointId: "endpoint",
        },
      ),
      startSecond(),
      startFirst({ model: "later-model" }),
    ]);

    expect(first.recorded()).toBe(true);
    expect(second.recorded()).toBe(true);
    const identity = {
      chatSessionId: turn.chatSessionId,
      projectId: turn.projectId,
      userMessageId: preflight.userMsg.id,
      assistantMessageId: preflight.assistantMsg.id,
      userMessage: preflight.userMsg.content,
    };
    const timestamps = {
      userCreatedAt: preflight.userMsg.createdAt,
      assistantCreatedAt: preflight.assistantMsg.createdAt,
    };
    expect(notify.mock.calls).toEqual([
      [
        {
          ...identity,
          event: "start",
          operationId: turn.operationId,
          expectedWorkspacePath: turn.workspacePath,
          provider: "resolved",
          model: "model",
          endpointId: "endpoint",
          w0: {
            ...timestamps,
            turn: {
              activeSceneId: "scene",
              effectiveSceneId: "scene",
              mentionedSceneIds: ["mentioned-scene"],
              mentionedCodexIds: ["mentioned-codex"],
              commandInstruction: turn.commandInstruction,
            },
            limits: {
              tokenBudget: 37_000,
              maxToolCalls: 16,
              maxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
            },
          },
        },
      ],
      [
        {
          ...identity,
          event: "start",
          operationId: "second",
          expectedWorkspacePath: "/next-workspace",
          w0: {
            ...timestamps,
            turn: {
              activeSceneId: null,
              effectiveSceneId: null,
              mentionedSceneIds: [],
              mentionedCodexIds: [],
              commandInstruction: null,
            },
            limits: {
              tokenBudget: 82_000,
              maxToolCalls: 25,
              maxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
            },
          },
        },
      ],
    ]);
    for (const [request] of notify.mock.calls) {
      expect(parseAgentRunNotifyRequest(request).ok).toBe(true);
    }
  });

  it("開始の記録後に注入を一度だけ送り、後続の切れ目が続く", async () => {
    const startReply = deferred<"recorded">();
    const notify = vi.fn(() => startReply.promise);
    const run = createTurnAgentRunFactory(notify)(turn)!;
    const exposure = {
      items: [
        {
          entryId: "codex",
          entryVersion: 1,
          appliedPhases: [],
          released: true,
        },
      ],
      unrecorded: true,
    };
    const question: QuestionCut = {
      kind: "question",
      toolUseId: "ask",
      spec: {
        questions: [
          { question: "質問", kind: "text", options: [], allowFreeText: true },
        ],
      },
    };
    run.captureInjection(exposure);
    const startAgentRun = run.startFor(37_000, 16);
    const started = startAgentRun();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(run.recorded()).toBe(false);
    expect(checkpoint).not.toHaveBeenCalled();
    startReply.resolve("recorded");
    await started;
    expect(run.recorded()).toBe(true);
    run.checkpoint(question);
    await startAgentRun();
    await startAgentRun();
    await run.closed("project_switch");
    expect(checkpoint.mock.calls.map(([request]) => request.cut)).toEqual([
      { kind: "injection", ...exposure },
      question,
    ]);
  });

  it("空の注入記録も送り、返事が来る前に最初の開始が解決する", async () => {
    const sent = deferred<undefined>();
    checkpoint.mockReturnValue(sent.promise);
    const run = createTurnAgentRunFactory(async () => "recorded")(turn)!;
    run.captureInjection(emptyExposure);
    const finished = vi.fn();
    const started = run.startFor(37_000, 16)().then(finished);
    try {
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
      expect(finished).toHaveBeenCalledOnce();
      expect(checkpoint).toHaveBeenCalledWith({
        operationId: turn.operationId,
        projectId: turn.projectId,
        expectedWorkspacePath: turn.workspacePath,
        cut: injectionCut,
      });
    } finally {
      sent.resolve(undefined);
      await started;
      await run.closed("project_switch");
    }
  });

  it.each([
    ["開始が未記録", "unrecorded", emptyExposure],
    ["捕捉した値が無い", "recorded", undefined],
  ] as const)("%s ときは注入を送らない", async (_, reply, exposure) => {
    const run = createTurnAgentRunFactory(async () => reply)(turn)!;
    run.captureInjection(exposure);
    await run.startFor(37_000, 16)();
    await run.closed("project_switch");
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it("開始が時間切れなら、後から記録の返事が来ても注入を送らない", async () => {
    vi.useFakeTimers();
    try {
      const startReply = deferred<"recorded">();
      const notify = vi
        .fn<typeof notifyAgentRun>()
        .mockReturnValueOnce(startReply.promise)
        .mockResolvedValue("recorded");
      const run = createTurnAgentRunFactory(notify)(turn)!;
      run.captureInjection(emptyExposure);
      const started = run.startFor(37_000, 16)();
      await vi.advanceTimersByTimeAsync(2_000);
      await started;
      expect(run.recorded()).toBe(false);
      startReply.resolve("recorded");
      await run.closed("project_switch");
      expect(checkpoint).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("開始が解決する前に終端を呼んだ回は注入を送らない", async () => {
    const startReply = deferred<"recorded">();
    const run = createTurnAgentRunFactory(() => startReply.promise)(turn)!;
    run.captureInjection(emptyExposure);
    const started = run.startFor(37_000, 16)();
    const closed = run.closed("project_switch");
    startReply.resolve("recorded");
    await Promise.all([started, closed]);
    expect(run.recorded()).toBe(true);
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it.each(["変更なし", "injection", "question", "tool_result", "counters"])(
    "通常の回：未記録の切れ目（%s）があっても質問・次の送信・確定が続く",
    async (unrecorded) => {
      ipc.enabled = true;
      ipc.checkpoint.mockImplementation(async ({ cut }) => ({
        status: cut.kind === unrecorded ? "unrecorded" : "recorded",
      }));
      const notify = vi
        .fn<typeof notifyAgentRun>()
        .mockResolvedValue("recorded");
      const run = createTurnAgentRunFactory(notify)(turn)!;
      run.captureInjection(emptyExposure);
      const start = run.startFor(1000, 10);
      const runtime = createChatUserQuestionRuntime();
      const set = vi.fn();
      const ask = createAskUserToolHandler({
        set,
        runtime,
        checkpoint: run.checkpoint,
        projectId: turn.projectId,
        sceneId: "scene",
        getSessionId: () => turn.chatSessionId,
        dismissNote: "",
      });
      const send = vi
        .fn()
        .mockResolvedValueOnce({
          stopReason: "tool_use",
          blocks: [
            {
              type: "tool_use",
              name: "ask_user",
              id: "ask",
              input: { questions: [{ question: "質問", kind: "text" }] },
            },
          ],
        })
        .mockResolvedValue({
          stopReason: "end_turn",
          blocks: [{ type: "text", content: "完了" }],
        });
      const loop = runAgentLoop({
        messages: [],
        tools: [
          {
            name: "ask_user",
            description: "",
            inputSchema: { type: "object", properties: {}, required: [] },
          },
        ],
        tokenBudget: 1000,
        callLimitMessage: "",
        tokenBudgetMessage: "",
        sendToLLM: async (messages) => {
          await start();
          return send(messages);
        },
        executeTool: async (name, id, input) => ask(name, id, input)!,
        onCheckpoint: run.checkpointFor(
          { callCount: () => 0 },
          { attempts: () => 0 },
          { irCounts: () => ({ calls: 0, chars: 0 }) },
        ),
        onProgress: vi.fn(),
        onTextChunk: vi.fn(),
      });
      await vi.waitFor(() => expect(ipc.checkpoint).toHaveBeenCalledTimes(2));
      expect(
        set.mock.calls[0]![0].pendingUserQuestionBySession.get(
          turn.chatSessionId,
        ),
      ).toMatchObject({ toolCallId: "ask" });
      expect(send).toHaveBeenCalledOnce();
      runtime.resolve(
        turn.chatSessionId,
        buildAskUserResult(
          "ask",
          { answers: [{ questionIndex: 0, question: "質問", text: "回答" }] },
          "",
        ),
      );
      const result = await loop;
      expect(result.stoppedReason).toBe("completed");
      await run.finalizing("completed");
      await run.finalized();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]![0].at(-1)).toMatchObject({
        role: "tool_result",
        content: expect.stringContaining("回答"),
      });
      expect(
        ipc.checkpoint.mock.calls.map(([request]) => request.cut.kind),
      ).toEqual(["injection", "question", "tool_result", "counters"]);
      expect(notify.mock.calls.map(([request]) => request)).toMatchObject([
        { event: "start" },
        { event: "finalizing", word: "completed" },
        { event: "finalized" },
      ]);
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("引き継ぎの戻り値の checkpoint から世代付きの注入を送る", async () => {
    const { adoptTurnAgentRun } = await import("./agentRunTurnWiring");
    vi.mocked(notifyAgentRun).mockResolvedValueOnce("recorded");
    const adopted = adoptTurnAgentRun({
      operationId: turn.operationId,
      projectId: turn.projectId,
      chatSessionId: turn.chatSessionId,
      assistantMessageId: preflight.assistantMsg.id,
      expectedWorkspacePath: turn.workspacePath,
    });
    const cut = { ...injectionCut, generation: 4 };
    ipc.enabled = true;
    ipc.checkpoint.mockResolvedValue({ status: "recorded" });
    await expect(adopted.checkpoint(cut)).resolves.toBe("recorded");
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith({
      operationId: turn.operationId,
      projectId: turn.projectId,
      expectedWorkspacePath: turn.workspacePath,
      cut,
    });
    await adopted.closed("project_switch");
  });
});
