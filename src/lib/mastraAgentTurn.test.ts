// MP-3b (DR-MP3-4): the renderer's wrapper of the Mastra agent turn commands.
// Nothing calls it yet (the engine branch is MP-4); it folds Main's typed
// answers into values and rethrows every other failure.
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_CANCEL_COMMAND,
  MASTRA_AGENT_TURN_REFUSAL_REASONS,
  MASTRA_AGENT_TURN_START_COMMAND,
  parseMastraAgentTurnProgressPayload,
  type MastraAgentTurnStartRequest,
} from "@/../electron/shared/mastraAgentTurnWire";
import { MASTRA_AGENT_TURN_PROGRESS_EVENT } from "@/../electron/shared/ipcContract";
import { MASTRA_AGENT_TURN_QUESTION_EVENT } from "@/../electron/shared/ipcContract";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: invokeMock,
  invokeMastraAgentTurnControl: invokeMock,
  listen: listenMock,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "writer-session-1",
}));

import { IpcInvokeError } from "@/lib/tauri";
import {
  answerMastraAgentTurnQuestion,
  cancelMastraAgentTurn,
  listenMastraAgentTurnQuestion,
  listenMastraAgentTurnProgress,
  startMastraAgentTurn,
  updateMastraTurnVisibility,
} from "./mastraAgentTurn";

const TURN_ID = "8f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a";

const REQUEST = {
  turnId: TURN_ID,
  sessionVisible: false,
  chatSessionId: "session-1",
  writerSessionId: "writer-session-1",
  projectId: "project-1",
  projectLoaded: true,
  currentSceneId: "scene-1",
  chatMessageId: "message-1",
  userMessageId: "user-1",
  messages: [{ role: "user", content: "SECRET-CHAT-TEXT" }],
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
    fallbackSystem: "system",
  },
  tools: [],
} satisfies MastraAgentTurnStartRequest;

beforeEach(() => {
  invokeMock.mockReset();
  listenMock.mockReset();
});

describe("startMastraAgentTurn", () => {
  it("invokes the start command with exactly the request's keys", async () => {
    invokeMock.mockResolvedValue({
      status: "refused",
      command: "start",
      reason: "gate-closed",
    });
    await startMastraAgentTurn(REQUEST);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [command, args] = invokeMock.mock.calls[0] as [string, object];
    // The literal in the wrapper (which the AI path scan reads) is the wire's constant.
    expect(command).toBe(MASTRA_AGENT_TURN_START_COMMAND);
    expect(args).toEqual(REQUEST);
    expect(Object.keys(args)).toEqual(Object.keys(REQUEST));
  });

  it("folds every typed refusal into a value", async () => {
    for (const reason of MASTRA_AGENT_TURN_REFUSAL_REASONS) {
      invokeMock.mockResolvedValue({
        status: "refused",
        command: "start",
        reason,
      });
      await expect(startMastraAgentTurn(REQUEST)).resolves.toEqual({
        kind: "refused",
        reason,
      });
    }
  });

  it("開始時の busy だけに枠を待った印を認める", async () => {
    const waited = {
      status: "refused",
      command: "start",
      reason: "busy",
      waitedForSlot: true,
    };
    invokeMock.mockResolvedValueOnce(waited);
    await expect(startMastraAgentTurn(REQUEST)).resolves.toEqual({
      kind: "refused",
      reason: "busy",
      waitedForSlot: true,
    });
    for (const invalid of [
      { ...waited, reason: "capacity" },
      { ...waited, waitedForSlot: 1 },
      { ...waited, command: "cancel" },
      { ...waited, extra: true },
    ]) {
      invokeMock.mockResolvedValueOnce(invalid);
      await expect(startMastraAgentTurn(REQUEST)).resolves.toEqual({
        kind: "invalid-response",
      });
    }
  });

  it("returns the completed turn's execution and raw response", async () => {
    const response = {
      blocks: [{ type: "text", content: "ok" }],
      stopReason: "end_turn",
    };
    invokeMock.mockResolvedValue({
      status: "completed",
      turnId: TURN_ID,
      executionId: "exec-1",
      response,
    });
    await expect(startMastraAgentTurn(REQUEST)).resolves.toEqual({
      kind: "completed",
      turnId: TURN_ID,
      executionId: "exec-1",
      response,
      loopResult: null,
    });
  });

  it("passes loop results through and normalizes their absence to null", async () => {
    const loopResult = {
      finalText: "partial",
      toolCallRecords: [],
      stoppedReason: "aborted",
      usage: { totalTokens: 1, tokensIn: null, tokensOut: null, cost: null },
      citations: [],
      finalThinkingBlocks: [],
    } as const;
    invokeMock.mockResolvedValue({
      status: "completed",
      turnId: TURN_ID,
      executionId: "exec-1",
      response: { blocks: [], stopReason: "tool_use" },
      loopResult,
      memorySaved: true,
    });
    await expect(startMastraAgentTurn(REQUEST)).resolves.toMatchObject({
      kind: "completed",
      memorySaved: true,
      loopResult,
    });
  });

  it("returns the typed context-window terminal unchanged", async () => {
    const result = {
      status: "context-window-exceeded",
      turnId: TURN_ID,
      usage: {
        contextTokens: 6,
        toolTokens: 2,
        envelopeTokens: 1,
        safetyMarginTokens: 1,
        inputTokens: 9,
        outputReservedTokens: 2,
        reservedTotalTokens: 12,
        contextWindow: 9,
        remainingTokens: -3,
        overflowTokens: 3,
      },
      overflowTokens: 3,
    };
    invokeMock.mockResolvedValue(result);
    await expect(startMastraAgentTurn(REQUEST)).resolves.toEqual({
      kind: "context-window-exceeded",
      turnId: TURN_ID,
      usage: result.usage,
      overflowTokens: 3,
    });
  });

  it("folds a restricted profile's denial into the restricted refusal", async () => {
    invokeMock.mockRejectedValue(
      new IpcInvokeError(MASTRA_AGENT_TURN_START_COMMAND, {
        code: "UNKNOWN",
        message:
          "D2A_EGRESS_DENIED: old-external-ai: route mastra_agent_turn_start is unavailable",
        retryable: false,
        outcome: "failed",
      }),
    );
    await expect(startMastraAgentTurn(REQUEST)).resolves.toEqual({
      kind: "refused",
      reason: "restricted",
    });
  });

  it("rethrows any other failure and never turns it into a refusal", async () => {
    const failure = new Error("IPC_TIMEOUT or anything else");
    invokeMock.mockRejectedValue(failure);
    await expect(startMastraAgentTurn(REQUEST)).rejects.toBe(failure);
  });

  it("an answer that is not of the route is invalid-response", async () => {
    for (const answer of [
      null,
      "x",
      {},
      { status: "refused", command: "cancel", reason: "busy" },
      { status: "refused", command: "start", reason: "nope" },
      { status: "completed", turnId: "t", executionId: "e", response: {} },
    ]) {
      invokeMock.mockResolvedValue(answer);
      await expect(startMastraAgentTurn(REQUEST)).resolves.toEqual({
        kind: "invalid-response",
      });
    }
  });
});

describe("cancelMastraAgentTurn", () => {
  it.each([false, true])(
    "表示の通知には回 ID と sessionVisible=%s を渡す",
    async (sessionVisible) => {
      invokeMock.mockResolvedValue({
        status: "ok",
        turnId: TURN_ID,
        found: true,
      });
      await expect(
        updateMastraTurnVisibility(TURN_ID, sessionVisible),
      ).resolves.toEqual({ kind: "ok", found: true });
      expect(invokeMock).toHaveBeenCalledWith(
        MASTRA_AGENT_TURN_CANCEL_COMMAND,
        {
          turnId: TURN_ID,
          sessionVisible,
        },
      );
    },
  );

  it("sends only the turn ID and maps the answers", async () => {
    invokeMock.mockResolvedValue({
      status: "ok",
      turnId: TURN_ID,
      found: true,
    });
    await expect(cancelMastraAgentTurn({ turnId: TURN_ID })).resolves.toEqual({
      kind: "ok",
      found: true,
    });
    expect(invokeMock).toHaveBeenCalledWith(MASTRA_AGENT_TURN_CANCEL_COMMAND, {
      turnId: TURN_ID,
    });
    invokeMock.mockResolvedValue({
      status: "ok",
      turnId: TURN_ID,
      found: false,
    });
    await expect(cancelMastraAgentTurn({ turnId: TURN_ID })).resolves.toEqual({
      kind: "ok",
      found: false,
    });
    invokeMock.mockResolvedValue({
      status: "refused",
      command: "cancel",
      reason: "gate-closed",
    });
    await expect(cancelMastraAgentTurn({ turnId: TURN_ID })).resolves.toEqual({
      kind: "refused",
      reason: "gate-closed",
    });
    invokeMock.mockResolvedValue({ status: "ok", turnId: "t", found: true });
    await expect(cancelMastraAgentTurn({ turnId: TURN_ID })).resolves.toEqual({
      kind: "invalid-response",
    });
  });

  it("does not forward anything else a caller put on the request object", async () => {
    invokeMock.mockResolvedValue({
      status: "ok",
      turnId: TURN_ID,
      found: false,
    });
    await cancelMastraAgentTurn({
      turnId: TURN_ID,
      executionId: "exec-1",
    } as never);
    expect(invokeMock.mock.calls[0][1]).toEqual({ turnId: TURN_ID });
  });
});

describe("the MP-4 renderer engine owns the wrapper entry", () => {
  it("loads the wrapper from the engine module only", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join, resolve } = await import("node:path");
    const root = resolve(__dirname, "..");
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") walk(full);
        } else if (
          /\.tsx?$/u.test(entry.name) &&
          !/\.test\.tsx?$/u.test(entry.name) &&
          !full.endsWith(join("lib", "mastraAgentTurn.ts")) &&
          !full.endsWith(
            join("application", "chat", "mastraAgentTurnResponder.ts"),
          ) &&
          /mastraAgentTurn["']/u.test(readFileSync(full, "utf8"))
        ) {
          importers.push(full.slice(root.length + 1));
        }
      }
    };
    walk(root);
    expect(importers).toEqual(["application/chat/chatTurnMastraEngine.ts"]);
  });
});

function progressPayload(sequence: number, turnId = TURN_ID) {
  return { turnId, sequence, event: { kind: "stopped", reason: "user-stop" } };
}

describe("listenMastraAgentTurnProgress", () => {
  function captureListener() {
    const handlers: Array<(payload: unknown) => void> = [];
    const remove = vi.fn();
    listenMock.mockImplementation(
      async (
        channel: string,
        handler: (payload: unknown) => void,
      ): Promise<() => void> => {
        expect(channel).toBe(MASTRA_AGENT_TURN_PROGRESS_EVENT);
        handlers.push(handler);
        return remove;
      },
    );
    return { handlers, remove };
  }

  const reply = (sequence: number) => ({
    ...progressPayload(sequence),
    event: { kind: "response-text", text: `part ${sequence}` },
  });

  it("does not deliver reply text after a skipped sequence", async () => {
    const { handlers } = captureListener();
    const callback = vi.fn();
    await listenMastraAgentTurnProgress(TURN_ID, callback);
    for (const sequence of [1, 3, 2]) handlers[0](reply(sequence));
    expect(callback).toHaveBeenCalledExactlyOnceWith(reply(1));
  });

  it("delivers a reply-text event that the progress check rejects on its own", async () => {
    const { handlers } = captureListener();
    const callback = vi.fn();
    await listenMastraAgentTurnProgress(TURN_ID, callback);
    const payload = reply(1);
    expect(parseMastraAgentTurnProgressPayload(payload).ok).toBe(false);
    handlers[0](payload);
    expect(callback).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it("parses payloads and ignores malformed events and other turns", async () => {
    const { handlers } = captureListener();
    const callback = vi.fn();
    await listenMastraAgentTurnProgress(TURN_ID, callback);
    expect(listenMock).toHaveBeenCalledExactlyOnceWith(
      MASTRA_AGENT_TURN_PROGRESS_EVENT,
      expect.any(Function),
    );
    handlers[0]({ ...progressPayload(1), extra: true });
    const event = { kind: "memory-degraded", source: "history" };
    const own = { ...progressPayload(1), event };
    handlers[0]({ ...own, event: { ...event, message: "private" } });
    handlers[0]({ ...own, turnId: "5b2e3d4c-0a1b-42c3-8d4e-5f60718293a4" });
    handlers[0](own);
    expect(callback).toHaveBeenCalledExactlyOnceWith(own);
  });

  it.each([1, 3])(
    "stops applying events after a duplicate or skipped sequence (%i)",
    async (badSequence) => {
      const { handlers } = captureListener();
      const callback = vi.fn();
      await listenMastraAgentTurnProgress(TURN_ID, callback);
      handlers[0](progressPayload(1));
      handlers[0](progressPayload(badSequence));
      handlers[0](progressPayload(2));
      expect(callback).toHaveBeenCalledExactlyOnceWith(progressPayload(1));
    },
  );

  it("unlistens once and blocks callbacks from an already queued event", async () => {
    const { handlers, remove } = captureListener();
    const callback = vi.fn();
    const unlisten = await listenMastraAgentTurnProgress(TURN_ID, callback);
    handlers[0](progressPayload(1));
    unlisten();
    unlisten();
    handlers[0](progressPayload(2));
    expect(remove).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledExactlyOnceWith(progressPayload(1));
  });
});

describe("MP-5 UI question wrapper", () => {
  it("validates question events and removes the listener", async () => {
    let handler: ((payload: unknown) => void) | undefined;
    const remove = vi.fn();
    listenMock.mockImplementation(
      async (channel: string, listener: (payload: unknown) => void) => {
        expect(channel).toBe(MASTRA_AGENT_TURN_QUESTION_EVENT);
        handler = listener;
        return remove;
      },
    );
    const callback = vi.fn();
    const unlisten = await listenMastraAgentTurnQuestion(callback);
    const payload = {
      turnId: TURN_ID,
      requestId: "0f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a",
      toolCallId: "call-1",
      toolName: "get_ui_state",
      args: {},
      deadlineAt: Date.now() + 5_000,
    };
    handler?.({ ...payload, approved: true });
    handler?.(payload);
    expect(callback).toHaveBeenCalledExactlyOnceWith(payload);
    unlisten();
    unlisten();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("sends only the answer wire and parses Main's no-pending refusal", async () => {
    invokeMock.mockResolvedValue({ status: "refused", reason: "no-pending" });
    const request = {
      requestId: "0f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a",
      refusal: "authority-revoked" as const,
    };
    await expect(answerMastraAgentTurnQuestion(request)).resolves.toEqual({
      kind: "refused",
      reason: "no-pending",
    });
    expect(invokeMock).toHaveBeenCalledExactlyOnceWith(
      MASTRA_AGENT_TURN_ANSWER_COMMAND,
      request,
    );
  });
});
