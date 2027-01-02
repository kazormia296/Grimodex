import { beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Listener>();
const order: string[] = [];
const invokeMock = vi.hoisted(() =>
  vi.fn(async (command: string) => {
    order.push(`invoke:${command}`);
    if (command === "abort_chat_stream") {
      return {
        abortCommandAcknowledged: true,
        transportTerminationObserved: true,
      };
    }
    if (command === "send_agent_message") {
      return {
        blocks: [
          { type: "tool_use", id: "tool-1", name: "search", input: {} },
          { type: "thinking", content: "visible" },
          { type: "text", content: "answer" },
        ],
        stopReason: "tool_use",
        inputTokens: 20,
        outputTokens: 8,
      };
    }
    return undefined;
  }),
);
const listenMock = vi.hoisted(() =>
  vi.fn(async (event: string, listener: Listener) => {
    listeners.set(event, listener);
    return () => listeners.delete(event);
  }),
);
const beginMock = vi.hoisted(() =>
  vi.fn(async (input: Record<string, unknown>) => {
    order.push("audit:begin");
    return {
      ...input,
      expectedWorkspacePath: "/workspace",
      operationId: input.operationId ?? "operation",
      executionId: input.executionId ?? "execution",
      parentExecutionId: input.parentExecutionId ?? null,
      startedAt: 1,
    };
  }),
);
const dispatchMock = vi.hoisted(() =>
  vi.fn(async () => {
    order.push("audit:dispatch");
  }),
);
const completeMock = vi.hoisted(() =>
  vi.fn(async () => {
    order.push("audit:complete");
  }),
);
const recordPartialMock = vi.hoisted(() =>
  vi.fn(async (_handle: unknown, response: { streamSequence: number }) => {
    order.push(`audit:partial:${response.streamSequence}`);
  }),
);
const failMock = vi.hoisted(() =>
  vi.fn(async () => {
    order.push("audit:fail");
  }),
);
const cancelMock = vi.hoisted(() =>
  vi.fn(async (_handle: unknown, _details: unknown) => {
    order.push("audit:cancel");
  }),
);

vi.mock("@/lib/tauri", () => ({ invoke: invokeMock, listen: listenMock }));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: beginMock,
  markAiAuditDispatched: dispatchMock,
  completeAiAuditExecution: completeMock,
  failAiAuditExecution: failMock,
  cancelAiAuditExecution: cancelMock,
  attemptAiAuditPersistenceFailureTerminal: vi.fn(async () => undefined),
  recordAiAuditPartial: recordPartialMock,
  recordAiAuditPartials: vi.fn(
    async (
      handle: unknown,
      partials: Array<{ response: { streamSequence: number } }>,
    ) => {
      for (const partial of partials) {
        await recordPartialMock(handle, partial.response);
      }
    },
  ),
}));

import { sendAgentMessage, sendChatMessageStream } from "./chatApi";
import { startChatMessageStream } from "./chatStreamTransport";
import { sendCliChatStream, startCliChatStream } from "./cliApi";
import { DEFAULT_AI_SETTINGS } from "./types";
import { useAiSettingsStore } from "./store";
import { debugLog } from "@/lib/debugLog";
import { AGENT_TOOL_STOP_CODE } from "@/../electron/shared/agentToolFailure";
import { AI_REQUEST_STOPPED_BY_USER } from "@/../electron/shared/aiRequestStop";

const AGENT_PATHS = [
  "AI audit path: chat_agent_main",
  "AI audit path: agent_research_subagent",
  "AI audit path: context_creator",
] as const;

function sendAgentMessageWithSignal(executionId: string, signal: AbortSignal) {
  return sendAgentMessage(
    [{ role: "user", content: "review everything" }],
    [],
    {
      projectId: "project-1",
      pathId: "chat_agent_main",
      executionId,
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    signal,
  );
}

function emitChat(
  channel: "chat:stream-chunk" | "chat:stream-done" | "chat:stream-error",
  payload: Record<string, unknown>,
  streamId = "execution",
): void {
  listeners.get(channel)?.({ streamId, ...payload });
}

describe("chat and Agent audit contracts", () => {
  beforeEach(() => {
    listeners.clear();
    order.length = 0;
    vi.clearAllMocks();
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "gpt-5.6",
      },
    });
  });

  it.each(AGENT_PATHS)("%s", async (label) => {
    const pathId = label.slice("AI audit path: ".length);
    await sendAgentMessage(
      [{ role: "user", content: "review everything" }],
      [
        {
          name: "search",
          description: "Search",
          inputSchema: { type: "object", properties: {}, required: [] },
        },
      ],
      {
        projectId: "project-1",
        pathId,
        operationId: "turn-1",
        executionId: `execution-${pathId}`,
        parentExecutionId: "parent-1",
      },
      undefined,
    );

    expect(order).toEqual([
      "audit:begin",
      "audit:dispatch",
      "invoke:send_agent_message",
      "audit:complete",
    ]);
    expect(beginMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pathId,
        operationId: "turn-1",
        parentExecutionId: "parent-1",
        request: expect.objectContaining({
          messages: [{ role: "user", content: "review everything" }],
          tools: [
            {
              name: "search",
              description: "Search",
              inputSchema: { type: "object", properties: {}, required: [] },
            },
          ],
        }),
      }),
    );
    expect(invokeMock).toHaveBeenCalledWith(
      "send_agent_message",
      expect.objectContaining({
        auditContext: expect.objectContaining({
          expectedWorkspacePath: "/workspace",
          projectId: "project-1",
          operationId: "turn-1",
          executionId: `execution-${pathId}`,
          parentExecutionId: "parent-1",
          pathId,
        }),
      }),
      expect.anything(),
    );
  });

  it("引数を読めなかった印は、道具の入口にだけ渡し、監査に残さない", async () => {
    const call = { type: "tool_use", id: "bad", name: "search", input: {} };
    invokeMock.mockResolvedValueOnce({
      blocks: [{ ...call, inputUnreadable: true }, call],
      stopReason: "tool_use",
      inputTokens: 1,
      outputTokens: 1,
    } as never);
    const response = await sendAgentMessage([], [], {
      projectId: "project",
      pathId: "chat_agent_main",
    });
    expect(response.blocks).toEqual([{ ...call, inputUnreadable: true }, call]);
    expect(completeMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        response: expect.objectContaining({ blocks: [call, call] }),
      }),
    );
  });

  it("aborts an in-flight agent send and cancels its audit execution", async () => {
    let rejectSend: ((error: Error) => void) | undefined;
    invokeMock
      .mockImplementationOnce((command: string) => {
        order.push(`invoke:${command}`);
        return new Promise<Awaited<ReturnType<typeof invokeMock>>>(
          (_resolve, reject) => {
            rejectSend = reject;
          },
        );
      })
      .mockImplementationOnce(async (command: string) => {
        order.push(`invoke:${command}`);
        throw new Error("abort request failed");
      });
    const controller = new AbortController();
    const warn = vi.spyOn(debugLog, "warn");
    const send = sendAgentMessageWithSignal(
      "execution-agent-stop",
      controller.signal,
    );
    await vi.waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "send_agent_message",
        expect.anything(),
        expect.anything(),
      ),
    );

    controller.abort();
    await vi.waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("abort_chat_stream", {
        streamId: "execution-agent-stop",
      }),
    );
    rejectSend?.(new Error("AI_REQUEST_STOPPED_BY_USER"));
    await expect(send).rejects.toThrow("AI_REQUEST_STOPPED_BY_USER");

    expect(cancelMock).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: "execution-agent-stop" }),
      expect.objectContaining({
        reason: "stopped",
        metadata: expect.objectContaining({
          transportAbortRequested: true,
          abortCommandAcknowledged: false,
          transportTerminationObserved: true,
          providerAbortReceiptObserved: false,
        }),
      }),
    );
    expect(warn).toHaveBeenCalledWith(
      "ChatApi",
      "abort agent send",
      "abort command was not acknowledged",
    );
    warn.mockRestore();
    expect(failMock).not.toHaveBeenCalled();
  });

  it("marks a Stop rejection with the stop code, so the failure record reads it as Stop", async () => {
    let rejectSend: ((error: Error) => void) | undefined;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<Awaited<ReturnType<typeof invokeMock>>>(
          (_resolve, reject) => {
            rejectSend = reject;
          },
        ),
    );
    const controller = new AbortController();
    const send = sendAgentMessageWithSignal(
      "execution-stop-code",
      controller.signal,
    );
    await vi.waitFor(() => expect(rejectSend).toBeDefined());

    controller.abort();
    const rejection = new Error("AI_REQUEST_STOPPED_BY_USER");
    rejection.name = "IpcInvokeError";
    rejectSend?.(rejection);
    await expect(send).rejects.toThrow("AI_REQUEST_STOPPED_BY_USER");
    await expect(send).rejects.toHaveProperty("code", AGENT_TOOL_STOP_CODE);
    await expect(send).rejects.toHaveProperty("name", "IpcInvokeError");
  });

  it("records a different failure as failed even after Stop", async () => {
    let rejectSend: ((error: Error) => void) | undefined;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<Awaited<ReturnType<typeof invokeMock>>>(
          (_resolve, reject) => {
            rejectSend = reject;
          },
        ),
    );
    const controller = new AbortController();
    const send = sendAgentMessageWithSignal(
      "execution-stop-then-error",
      controller.signal,
    );
    await vi.waitFor(() => expect(rejectSend).toBeDefined());

    controller.abort();
    rejectSend?.(new Error("D2A_EGRESS_DENIED: legacy-request-stopped"));
    await expect(send).rejects.toThrow("D2A_EGRESS_DENIED");
    await expect(send).rejects.not.toHaveProperty("code", AGENT_TOOL_STOP_CODE);

    expect(failMock).toHaveBeenCalledOnce();
    expect(cancelMock).not.toHaveBeenCalled();
  });

  it("does not treat the exact stop marker as Stop while the signal has not fired", async () => {
    invokeMock.mockRejectedValueOnce(new Error(AI_REQUEST_STOPPED_BY_USER));
    const send = sendAgentMessageWithSignal(
      "execution-stop-marker-without-signal",
      new AbortController().signal,
    );

    await expect(send).rejects.toThrow(AI_REQUEST_STOPPED_BY_USER);
    await expect(send).rejects.not.toHaveProperty("code", AGENT_TOOL_STOP_CODE);

    expect(failMock).toHaveBeenCalledOnce();
    expect(cancelMock).not.toHaveBeenCalled();
  });

  it("does not treat a provider error that quotes the stop marker as Stop", async () => {
    let rejectSend: ((error: Error) => void) | undefined;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<Awaited<ReturnType<typeof invokeMock>>>(
          (_resolve, reject) => {
            rejectSend = reject;
          },
        ),
    );
    const controller = new AbortController();
    const send = sendAgentMessageWithSignal(
      "execution-stop-quoted-marker",
      controller.signal,
    );
    await vi.waitFor(() => expect(rejectSend).toBeDefined());

    controller.abort();
    rejectSend?.(
      new Error('API error 400: {"message":"AI_REQUEST_STOPPED_BY_USER"}'),
    );
    await expect(send).rejects.toThrow("API error 400");
    await expect(send).rejects.not.toHaveProperty("code", AGENT_TOOL_STOP_CODE);

    expect(failMock).toHaveBeenCalledOnce();
    expect(cancelMock).not.toHaveBeenCalled();
  });

  it("requests native cancellation before invoking a send with an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();

    await sendAgentMessageWithSignal(
      "execution-pre-aborted",
      controller.signal,
    );

    expect(order).toEqual([
      "audit:begin",
      "audit:dispatch",
      "invoke:abort_chat_stream",
      "invoke:send_agent_message",
      "audit:complete",
    ]);
    expect(invokeMock).toHaveBeenCalledWith("abort_chat_stream", {
      streamId: "execution-pre-aborted",
    });
    expect(cancelMock).not.toHaveBeenCalled();
    expect(failMock).not.toHaveBeenCalled();
  });

  describe.each([
    ["chat_stream_non_agent", "send_chat_message_stream"],
    ["cli_chat_stream", "send_cli_chat_stream"],
    ["chat_agent_main", "send_agent_message"],
  ] as const)("関係の道の監査（%s）", (pathId, command) => {
    const withPath = "system\n<codex_entries>甲と乙は友人。</codex_entries>";
    const messages = (system: string) => [
      { role: "system" as const, content: system },
      { role: "user" as const, content: "質問" },
    ];
    const cli = pathId === "cli_chat_stream";
    const send = (system: string) => {
      const context = {
        projectId: "project-1",
        pathId,
        operationId: "turn-stream",
      };
      const callbacks = {
        onTextDelta: vi.fn(),
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
      };
      if (cli)
        return sendCliChatStream(
          { cli: "codex", prompt: `${system}\n質問` },
          context,
          callbacks,
        );
      if (pathId === "chat_agent_main")
        return sendAgentMessage(messages(system), [], context);
      return sendChatMessageStream(
        messages(system),
        undefined,
        callbacks,
        context,
      );
    };

    it("道を添えた回も監査の開始に失敗したら送信しない", async () => {
      beginMock.mockRejectedValueOnce(new Error("audit unavailable"));
      await expect(send(withPath)).rejects.toThrow("audit unavailable");
      expect(beginMock).toHaveBeenCalledOnce();
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(invokeMock).not.toHaveBeenCalled();
    });

    it("道を添えた回と外した回の監査には、送った文だけを残す", async () => {
      for (const [index, system] of [withPath, "system"].entries()) {
        await send(system);
        const context = { systemCacheSegments: null, systemVolatileTail: null };
        const prompt = `${system}\n質問`;
        expect(invokeMock).toHaveBeenLastCalledWith(
          command,
          expect.objectContaining(
            cli
              ? { payload: { cli: "codex", prompt } }
              : { messages: messages(system), ...context },
          ),
          ...(command === "send_agent_message" ? [expect.anything()] : []),
        );
        const [audit] = beginMock.mock.calls[index];
        expect(audit.request).toEqual(
          expect.objectContaining(
            cli
              ? { messages: [{ role: "user", content: prompt }] }
              : { messages: messages(system), modelVisibleContext: context },
          ),
        );
        expect(JSON.stringify(audit)).not.toMatch(
          /丙|entry-[abc]|resendDropped|relationPath|notice14|送り直しには/,
        );
        if (system !== withPath)
          expect(JSON.stringify(audit)).not.toMatch(/甲|乙/);
        if (pathId !== "chat_agent_main") {
          listeners.get(cli ? "cli:stream-done" : "chat:stream-done")?.({
            streamId: "execution",
            stop_reason: "end_turn",
          });
        }
        await vi.waitFor(() =>
          expect(completeMock).toHaveBeenCalledTimes(index + 1),
        );
      }
      expect(beginMock).toHaveBeenCalledTimes(2);
      expect(invokeMock).toHaveBeenCalledTimes(2);
    });
  });

  it("AI audit path: chat_stream_non_agent", async () => {
    let releaseComplete: (() => void) | undefined;
    completeMock.mockImplementationOnce(() => {
      order.push("audit:complete");
      return new Promise<void>((resolve) => {
        releaseComplete = resolve;
      });
    });
    const onDone = vi.fn();
    const onTextDelta = vi.fn(() => order.push("ui:text"));
    const onThinkingDelta = vi.fn(() => order.push("ui:thinking"));
    await sendChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      {
        onTextDelta,
        onThinkingDelta,
        onDone,
        onError: vi.fn(),
      },
      {
        projectId: "project-1",
        pathId: "chat_stream_non_agent",
        operationId: "turn-stream",
      },
    );
    expect(invokeMock).toHaveBeenCalledWith(
      "send_chat_message_stream",
      expect.objectContaining({
        streamId: "execution",
        auditContext: expect.objectContaining({
          expectedWorkspacePath: "/workspace",
          projectId: "project-1",
          operationId: "turn-stream",
          pathId: "chat_stream_non_agent",
        }),
      }),
    );

    emitChat("chat:stream-chunk", {
      delta: "visible thinking",
      block_type: "thinking",
    });
    emitChat("chat:stream-chunk", {
      delta: "answer",
      block_type: "text",
    });
    emitChat("chat:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 4,
      output_tokens: 2,
    });
    emitChat("chat:stream-chunk", {
      delta: "must not escape after terminal snapshot",
      block_type: "text",
    });
    await vi.waitFor(() => expect(completeMock).toHaveBeenCalledOnce());
    expect(onDone).not.toHaveBeenCalled();
    expect(onTextDelta).toHaveBeenCalledOnce();
    expect(onThinkingDelta).toHaveBeenCalledOnce();
    expect(completeMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        response: {
          text: "answer",
          thinking: "visible thinking",
          stopReason: "end_turn",
        },
      }),
    );
    expect(
      recordPartialMock.mock.calls.map(([, response]) => response),
    ).toEqual([
      {
        streamSequence: 1,
        blockType: "thinking",
        delta: "visible thinking",
      },
      { streamSequence: 2, blockType: "text", delta: "answer" },
    ]);
    expect(order.indexOf("audit:partial:1")).toBeLessThan(
      order.indexOf("ui:thinking"),
    );
    expect(order.indexOf("audit:partial:2")).toBeLessThan(
      order.indexOf("ui:text"),
    );
    expect(order.indexOf("ui:text")).toBeLessThan(
      order.indexOf("audit:complete"),
    );

    releaseComplete?.();
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  });

  it("flushes observed deltas before an error terminal and blocks late chunks", async () => {
    const onTextDelta = vi.fn(() => order.push("ui:text"));
    const onError = vi.fn(() => order.push("ui:error"));
    await sendChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      {
        onTextDelta,
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError,
      },
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );

    emitChat("chat:stream-chunk", {
      delta: "before error",
      block_type: "text",
    });
    emitChat("chat:stream-error", { message: "provider failed" });
    emitChat("chat:stream-chunk", {
      delta: "late",
      block_type: "text",
    });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(recordPartialMock).toHaveBeenCalledOnce();
    expect(onTextDelta).toHaveBeenCalledOnce();
    expect(failMock).toHaveBeenCalledOnce();
    expect(order.indexOf("audit:partial:1")).toBeLessThan(
      order.indexOf("ui:text"),
    );
    expect(order.indexOf("ui:text")).toBeLessThan(order.indexOf("audit:fail"));
    expect(order.indexOf("audit:fail")).toBeLessThan(order.indexOf("ui:error"));
  });

  it("records Main's synthesized stage-2 terminal as not observing the transport's end (DA-2 L-6)", async () => {
    const onError = vi.fn();
    await sendChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      {
        onTextDelta: vi.fn(),
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError,
      },
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );
    emitChat("chat:stream-error", {
      message: "D2A_EGRESS_DENIED: profile-activation-stopped",
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError).toHaveBeenCalledWith(
      "D2A_EGRESS_DENIED: profile-activation-stopped",
    );
    expect(failMock).toHaveBeenCalledOnce();
    expect(failMock.mock.calls[0]).toEqual([
      expect.anything(),
      expect.objectContaining({
        error: {
          name: "ProviderError",
          message: "D2A_EGRESS_DENIED: profile-activation-stopped",
        },
        metadata: {
          profileEgressStop: "profile-activation-stopped",
          terminalSynthesizedByMain: true,
          transportTerminationObserved: false,
          auditObservationContinuedUntilTransportTerminal: false,
          abortRacedWithProviderFailure: false,
        },
      }),
    ]);

    // A provider error that only contains the marker is not Main's terminal.
    failMock.mockClear();
    const onSecondError = vi.fn();
    await sendChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      {
        onTextDelta: vi.fn(),
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError: onSecondError,
      },
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );
    emitChat("chat:stream-error", {
      message: "upstream said D2A_EGRESS_DENIED: profile-activation-stopped",
    });
    await vi.waitFor(() => expect(onSecondError).toHaveBeenCalledOnce());
    expect(
      (failMock.mock.calls[0] as unknown[] | undefined)?.[1],
    ).not.toHaveProperty("metadata");
  });

  it("records Main's synthesized terminal after a cancellation as no provider race and no observed transport end (DA-2 ST3-S5)", async () => {
    const onError = vi.fn();
    const cleanup = await sendChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      {
        onTextDelta: vi.fn(),
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError,
      },
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );
    cleanup();
    emitChat("chat:stream-error", {
      message: "D2A_EGRESS_DENIED: profile-activation-stopped",
    });
    await vi.waitFor(() => expect(failMock).toHaveBeenCalledOnce());
    expect(invokeMock).toHaveBeenCalledWith(
      "abort_chat_stream",
      expect.anything(),
    );
    expect(onError).not.toHaveBeenCalled();
    // Exact: the receipt's fields, then the synthesized terminal's overrides.
    expect(
      ((failMock.mock.calls[0] as unknown[])[1] as { metadata?: unknown })
        .metadata,
    ).toEqual({
      transportAbortRequested: true,
      abortCommandAcknowledged: true,
      transportTerminationObserved: false,
      providerAbortReceiptObserved: false,
      uiDeliveryEnded: true,
      auditObservationContinuedUntilTransportTerminal: false,
      cleanupReturnedBeforeTerminalAuditDurable: true,
      abortRacedWithProviderFailure: false,
      profileEgressStop: "profile-activation-stopped",
      terminalSynthesizedByMain: true,
    });
  });

  it("keeps correlated audit observation through abort quiescence while stopping UI immediately", async () => {
    const onTextDelta = vi.fn(() => order.push("ui:text"));
    const cleanup = await sendChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      {
        onTextDelta,
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
      },
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );
    emitChat("chat:stream-chunk", {
      delta: "before cleanup",
      block_type: "text",
    });
    await vi.waitFor(() => expect(onTextDelta).toHaveBeenCalledOnce());
    cleanup();
    emitChat("chat:stream-chunk", {
      delta: "in flight after cleanup",
      block_type: "text",
    });
    expect(onTextDelta).toHaveBeenCalledOnce();
    expect(cancelMock).not.toHaveBeenCalled();
    emitChat("chat:stream-done", {
      stop_reason: "stopped",
      input_tokens: null,
      output_tokens: null,
    });

    await vi.waitFor(() => expect(cancelMock).toHaveBeenCalledOnce());
    expect(onTextDelta).toHaveBeenCalledOnce();
    expect(recordPartialMock).toHaveBeenCalledTimes(2);
    expect(order.indexOf("audit:partial:1")).toBeLessThan(
      order.indexOf("ui:text"),
    );
    expect(order.indexOf("ui:text")).toBeLessThan(
      order.indexOf("audit:cancel"),
    );
    expect(cancelMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          transportAbortRequested: true,
          abortCommandAcknowledged: true,
          transportTerminationObserved: true,
          providerAbortReceiptObserved: false,
          cleanupReturnedBeforeTerminalAuditDurable: true,
          hardProcessKillMayLeaveDispatchedWithoutTerminal: true,
        }),
      }),
    );
    expect(cancelMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          providerAbortRequested: expect.anything(),
        }),
      }),
    );
    expect(cancelMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          providerAbortConfirmed: expect.anything(),
        }),
      }),
    );
  });

  it.each([
    ["chat", "missing_terminal"],
    ["cli", "missing_terminal"],
    ["chat", "error"],
    ["cli", "error"],
  ])(
    "%s は %s でも受信した本文だけを渡し、監査にも終了理由を残す",
    async (channel, stopReason) => {
      const callbacks = {
        onTextDelta: vi.fn(),
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
      };
      const stream =
        channel === "cli"
          ? await startCliChatStream(
              { cli: "claude", prompt: "質問" },
              { projectId: "project-1", pathId: "cli_chat_stream" },
              callbacks,
            )
          : await startChatMessageStream(
              [{ role: "user", content: "質問" }],
              undefined,
              callbacks,
              { projectId: "project-1", pathId: "chat_stream_non_agent" },
            );
      const streamId = stream.executionId;
      listeners.get(`${channel}:stream-chunk`)?.({
        streamId,
        block_type: "text",
        delta: "本文",
      });
      listeners.get(`${channel}:stream-done`)?.({
        streamId,
        stop_reason: stopReason,
      });
      const info = { stopReason };
      expect(await stream.result).toMatchObject({
        status: "completed",
        text: "本文",
        info,
      });
      expect(callbacks.onTextDelta).toHaveBeenCalledExactlyOnceWith("本文");
      expect(callbacks.onDone).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining(info),
      );
      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(completeMock).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({
          response: { text: "本文", thinking: "", ...info },
          usage: expect.objectContaining(info),
        }),
      );
    },
  );

  it("detaches projections without stopping or dropping pending audited history", async () => {
    const old = {
      onTextDelta: vi.fn(),
      onThinkingDelta: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const other = { ...old, onTextDelta: vi.fn(), onDone: vi.fn() };
    const next = { ...old, onTextDelta: vi.fn(), onDone: vi.fn() };
    const stream = await startChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      old,
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );
    const single = stream.subscribe(other);
    emitChat("chat:stream-chunk", { block_type: "text", delta: "one" });
    single.unsubscribe();
    await vi.waitFor(() => expect(old.onTextDelta).toHaveBeenCalledWith("one"));
    expect(other.onTextDelta).not.toHaveBeenCalled();

    emitChat("chat:stream-chunk", { block_type: "text", delta: "pending" });
    stream.detach();
    stream.subscribe(next);
    emitChat("chat:stream-chunk", { block_type: "text", delta: "new" });
    emitChat("chat:stream-done", { stop_reason: "end_turn", output_tokens: 3 });
    expect(await stream.result).toMatchObject({
      status: "completed",
      text: "onependingnew",
      thinking: "",
      info: { stopReason: "end_turn", outputTokens: 3 },
    });
    expect(next.onTextDelta.mock.calls).toEqual([["new"]]);
    expect(old.onTextDelta.mock.calls).toEqual([["one"]]);
    expect(old.onDone).not.toHaveBeenCalled();
    expect(next.onDone).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith(
      "abort_chat_stream",
      expect.anything(),
    );
    expect(recordPartialMock).toHaveBeenCalledTimes(3);
    expect(completeMock).toHaveBeenCalledOnce();
  });

  it("keeps an explicit Stop distinct from disposing the projection in the audit", async () => {
    const active = {
      onTextDelta: vi.fn(),
      onThinkingDelta: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const stream = await startChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      active,
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );
    stream.cancel();
    emitChat("chat:stream-done", { stop_reason: "stopped" });
    expect(await stream.result).toMatchObject({ status: "stopped" });
    expect(active.onDone).toHaveBeenCalledOnce();
    const details = cancelMock.mock.lastCall?.[1];
    expect(details).toMatchObject({
      metadata: {
        uiDeliveryEnded: false,
        transportAbortRequested: true,
      },
    });
    expect(details).not.toHaveProperty(
      "metadata.cleanupReturnedBeforeTerminalAuditDurable",
    );
  });

  it("keeps a detached session's deltas and result on its own execution while another session streams", async () => {
    const bus = new Map<string, Set<Listener>>();
    await listenMock.withImplementation(
      async (channel, listener) => {
        const sinks = bus.get(channel) ?? new Set<Listener>();
        sinks.add(listener);
        bus.set(channel, sinks);
        return () => sinks.delete(listener);
      },
      async () => {
        const sendEvent = (channel: string, streamId: string, body: object) => {
          for (const listener of bus.get(channel) ?? [])
            listener({ streamId, ...body });
        };
        const start = (
          executionId: string,
          onTextDelta: (delta: string) => void,
        ) =>
          startChatMessageStream(
            [{ role: "user", content: "hi" }],
            undefined,
            {
              onTextDelta,
              onDone: vi.fn(),
              onThinkingDelta: vi.fn(),
              onError: vi.fn(),
            },
            {
              projectId: "project-1",
              pathId: "chat_stream_non_agent",
              operationId: executionId,
              executionId,
            },
          );
        const oldUi = vi.fn(),
          activeUi = vi.fn();
        const old = await start("execution-a", oldUi);
        sendEvent("chat:stream-chunk", old.executionId, {
          block_type: "text",
          delta: "A pending",
        });
        old.detach();
        const active = await start("execution-b", activeUi);
        for (const [stream, delta] of [
          [old, "A detached"],
          [active, "B only"],
        ] as const) {
          sendEvent("chat:stream-chunk", stream.executionId, {
            block_type: "text",
            delta,
          });
          sendEvent("chat:stream-done", stream.executionId, {
            stop_reason: "end_turn",
          });
        }
        await expect(old.result).resolves.toMatchObject({
          status: "completed",
          text: "A pendingA detached",
        });
        await expect(active.result).resolves.toMatchObject({
          status: "completed",
          text: "B only",
        });
        expect(oldUi).not.toHaveBeenCalled();
        expect(activeUi.mock.calls).toEqual([["B only"]]);
        expect(completeMock).toHaveBeenCalledTimes(2);
        expect(invokeMock).not.toHaveBeenCalledWith(
          "abort_chat_stream",
          expect.anything(),
        );
      },
    );
  });

  it("ignores missing and mismatched stream events so an old A stream cannot enter B", async () => {
    const onTextDelta = vi.fn();
    const onDone = vi.fn();
    await sendChatMessageStream(
      [{ role: "user", content: "stream B" }],
      undefined,
      {
        onTextDelta,
        onThinkingDelta: vi.fn(),
        onDone,
        onError: vi.fn(),
      },
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );

    listeners.get("chat:stream-chunk")?.({
      delta: "missing id",
      block_type: "text",
    });
    emitChat(
      "chat:stream-chunk",
      { delta: "old A", block_type: "text" },
      "execution-a",
    );
    emitChat("chat:stream-chunk", {
      delta: "B only",
      block_type: "text",
    });
    emitChat("chat:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 1,
      output_tokens: 1,
    });

    await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(onTextDelta).toHaveBeenCalledExactlyOnceWith("B only");
    expect(recordPartialMock).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ delta: "B only" }),
    );
  });

  it("fails closed without exposing a delta when its durable partial append fails", async () => {
    recordPartialMock.mockRejectedValueOnce(new Error("ledger unavailable"));
    const onTextDelta = vi.fn();
    const onError = vi.fn();
    const stream = await startChatMessageStream(
      [{ role: "user", content: "stream" }],
      undefined,
      {
        onTextDelta,
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError,
      },
      { projectId: "project-1", pathId: "chat_stream_non_agent" },
    );
    emitChat("chat:stream-chunk", {
      delta: "must stay hidden",
      block_type: "text",
    });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(await stream.result).toEqual({
      status: "failed",
      source: "audit",
      message: expect.stringContaining("ledger unavailable"),
    });
    expect(onTextDelta).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("AI audit persistence failed"),
    );
    expect(invokeMock).toHaveBeenCalledWith("abort_chat_stream", {
      streamId: "execution",
    });
  });
});
