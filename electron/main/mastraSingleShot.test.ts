import { createHash } from "node:crypto";
import fs from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { runRoundTrip } from "./mastra/agentRuntime.js";
import {
  singleShotAgentBackend,
  singleShotBackend,
  streamShotBackend,
  type SingleShotRoundTrip,
} from "./mastraSingleShot.js";
import { mainRoundTripStreamTap } from "./roundTripStreamTap.js";

// 単発の 1 往復の差し込みは、main の生成時の引数だけで渡す。製品の入口・IPC・preload からは渡せない。
const HERE = import.meta.dirname;

const args = {
  messages: [{ role: "user", content: "find context" }],
  tools: [
    {
      name: "search_codex",
      description: "search",
      inputSchema: { type: "object", properties: {}, required: [] },
    },
  ],
  model: "model-a",
  provider: "openai",
  endpointId: "endpoint-a",
  auditContext: {
    expectedWorkspacePath: "/workspace",
    projectId: "project-a",
    operationId: "operation-a",
    executionId: "execution-a",
    parentExecutionId: null,
    pathId: "context_creator",
  },
};
const wire = JSON.stringify({
  blocks: [{ type: "text", content: "[]" }],
  stopReason: "end_turn",
});

function backend(sendAgentMessage: NapiBackendLike["sendAgentMessage"]) {
  return { sendAgentMessage } as NapiBackendLike;
}

describe("single-shot send_agent_message", () => {
  it("keeps the closed-gate Native path and exact send arguments", async () => {
    const send = vi.fn(async () => wire);
    const base = backend(send);
    const wrapped = singleShotAgentBackend(base, false);
    await expect(
      wrapped.sendAgentMessage?.(args, { provider: "provider-a" }, "key"),
    ).resolves.toBe(wire);
    expect(send).toHaveBeenCalledWith(args, { provider: "provider-a" }, "key");
  });

  it("accepts Native agent message variants and dispatches the request", async () => {
    const accepted = {
      ...args,
      thinking: { type: "adaptive", effort: "low", display: null },
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "user" },
        {
          role: "assistant",
          content: "assistant",
          toolUses: [{ id: "call", name: "search_codex", input: {} }],
          thinkingBlocks: [{ thinking: "thinking", signature: "sig" }],
        },
        {
          role: "tool_result",
          toolUseId: "call",
          content: "result",
          isError: false,
        },
      ],
    };
    const send = vi.fn(async () => wire);
    const roundTrip = vi.fn<SingleShotRoundTrip>(
      async ({ request, send: dispatch }) => {
        await dispatch(request, {});
      },
    );
    await singleShotAgentBackend(
      backend(send),
      true,
      roundTrip,
    ).sendAgentMessage?.(accepted, { provider: "provider-a" }, "key");
    expect(send).toHaveBeenCalledWith(
      accepted,
      { provider: "provider-a" },
      "key",
    );
  });

  it("runs the real round trip with tool history and budget_tokens", async () => {
    const request = {
      ...args,
      thinking: { type: "enabled", budget_tokens: 1024 },
      messages: [
        { role: "user", content: "find context" },
        {
          role: "assistant",
          content: "Searching.",
          toolUses: [{ id: "call", name: "search_codex", input: {} }],
        },
        {
          role: "tool_result",
          toolUseId: "call",
          content: "found context",
          isError: false,
        },
      ],
    };
    const send = vi.fn(async () => wire);
    await expect(
      singleShotAgentBackend(
        backend(send),
        true,
        runRoundTrip,
      ).sendAgentMessage?.(request, { provider: "provider-a" }, "key"),
    ).resolves.toBe(wire);
    expect(send).toHaveBeenCalledWith(
      request,
      { provider: "provider-a" },
      "key",
    );
  });

  it.each(["tool_use", "length"])(
    "引数を読めなかった道具があっても、応答を変えずに画面へ返す（%s）",
    async (stopReason) => {
      const reply = JSON.stringify({
        blocks: [
          { type: "text", content: "途中の本文" },
          {
            type: "tool_use",
            id: "bad",
            name: "search_codex",
            input: {},
            inputUnreadable: true,
          },
          { type: "tool_use", id: "good", name: "search_codex", input: {} },
        ],
        stopReason,
      });
      const send = vi.fn(async () => reply);
      await expect(
        singleShotAgentBackend(
          backend(send),
          true,
          runRoundTrip,
        ).sendAgentMessage?.(args, { provider: "provider-a" }, "key"),
      ).resolves.toBe(reply);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { thinking: { type: "enabled", budgetTokens: 1024 } },
    { messages: [{ role: "other", content: "x" }] },
    { messages: [{ role: "user", content: 1 }] },
    { messages: [{ role: "assistant", content: "x", toolUses: "invalid" }] },
    {
      messages: [
        {
          role: "assistant",
          content: "x",
          toolUses: [{ id: "x", name: "tool", input: undefined }],
        },
      ],
    },
    {
      messages: [
        { role: "tool_result", toolUseId: "x", content: "x", isError: "no" },
      ],
    },
    { messages: [{ content: "missing role" }] },
    { messages: [{ role: "user" }] },
    { tools: [{ name: "missing fields" }] },
    { auditContext: { ...args.auditContext, executionId: 12 } },
  ])("rejects agent request with invalid Native shape: %j", async (change) => {
    const send = vi.fn(async () => wire);
    await expect(
      singleShotAgentBackend(backend(send), true).sendAgentMessage?.(
        { ...args, ...change },
        { provider: "provider-a" },
        "key",
      ),
    ).rejects.toThrow("failed to deserialize args");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["image", "file"] as const)(
    "rejects user %s media before the single-shot Native send",
    async (type) => {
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
      const send = vi.fn(async () => wire);
      const request = {
        ...args,
        messages: [
          {
            role: "user",
            content: [
              type === "image"
                ? { type, image: url }
                : { type, data: url, mediaType: "image/png" },
            ],
          },
        ],
      } as unknown as typeof args;
      try {
        await expect(
          singleShotAgentBackend(
            backend(send),
            true,
            runRoundTrip,
          ).sendAgentMessage?.(request, { provider: "provider-a" }, "key"),
        ).rejects.toThrow("failed to deserialize args");
        expect(send).not.toHaveBeenCalled();
        expect(requests).toBe(0);
      } finally {
        const closed = once(server, "close");
        server.close();
        await closed;
      }
    },
  );

  it("aborts the round trip before it can dispatch another Native request", async () => {
    const send = vi.fn(async () => wire);
    const abortChatStream = vi.fn(async () => true);
    let rejectRoundTrip: ((reason: Error) => void) | undefined;
    let receivedSignal: AbortSignal | undefined;
    const roundTrip = vi.fn<SingleShotRoundTrip>(({ signal }) => {
      receivedSignal = signal;
      return new Promise((_, reject) => {
        rejectRoundTrip = reject;
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    });
    const wrapped = singleShotAgentBackend(
      { ...backend(send), abortChatStream } as NapiBackendLike,
      true,
      roundTrip,
    );
    const running = wrapped.sendAgentMessage?.(args, {}, "key");
    await vi.waitFor(() => expect(rejectRoundTrip).toBeDefined());
    await expect(wrapped.abortChatStream("execution-a")).resolves.toBe(true);
    const wasAborted = receivedSignal?.aborted;
    rejectRoundTrip?.(new Error("aborted"));
    await expect(running).rejects.toThrow("AI_REQUEST_STOPPED_BY_USER");
    expect(wasAborted).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(abortChatStream).toHaveBeenCalledWith("execution-a");
  });

  it("reports a stop after the Native response and before returning", async () => {
    const send = vi.fn(async () => wire);
    let finishRoundTrip: (() => void) | undefined;
    const roundTrip = vi.fn<SingleShotRoundTrip>(
      async ({ send: dispatch, request }) => {
        await dispatch(request, {});
        await new Promise<void>((resolve) => {
          finishRoundTrip = resolve;
        });
      },
    );
    const wrapped = singleShotAgentBackend(
      { ...backend(send), abortChatStream: vi.fn(async () => true) },
      true,
      roundTrip,
    );
    const running = wrapped.sendAgentMessage?.(args, {}, "key");
    await vi.waitFor(() => expect(finishRoundTrip).toBeDefined());
    await wrapped.abortChatStream("execution-a");
    finishRoundTrip?.();
    await expect(running).rejects.toThrow("AI_REQUEST_STOPPED_BY_USER");
    expect(send).toHaveBeenCalledOnce();
  });

  it("runs one round trip with the unchanged request, destination, and return wire", async () => {
    const send = vi.fn(async () => wire);
    const save = vi.fn();
    const record = vi.fn();
    const roundTrip = vi.fn<SingleShotRoundTrip>(
      async ({ request, send: dispatch }) => {
        await dispatch(request, {});
      },
    );
    const wrapped = singleShotAgentBackend(
      {
        ...backend(send),
        saveMemory: save,
        recordRun: record,
      } as NapiBackendLike,
      true,
      roundTrip,
    );
    await expect(
      wrapped.sendAgentMessage?.(args, { provider: "provider-a" }, "key"),
    ).resolves.toBe(wire);
    expect(roundTrip).toHaveBeenCalledTimes(1);
    expect(roundTrip.mock.calls[0]?.[0].settingsProvider).toBe("provider-a");
    expect(roundTrip.mock.calls[0]?.[0].request).toBe(args);
    expect(send).toHaveBeenCalledWith(args, { provider: "provider-a" }, "key");
    expect(roundTrip.mock.calls[0]?.[0].request.messages).toEqual(
      args.messages,
    );
    expect(save).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    "index.ts",
    "ipc.ts",
    "../preload/index.ts",
    "../shared/ipcContract.ts",
  ])("%s は singleShotRoundTrip を渡さない", (file) => {
    const text = fs.readFileSync(path.join(HERE, file), "utf8");
    if (file === "ipc.ts") {
      expect(text).toContain("mastraTurnOwner?.singleShotRoundTrip");
      expect(text.split("singleShotRoundTrip")).toHaveLength(3);
      expect(text).toContain("streamShotBackend(");
      return;
    }
    expect(text).not.toContain("singleShotRoundTrip");
  });
});

describe("エディタ内の逐次切替", () => {
  const request = {
    streamId: args.auditContext.executionId,
    messages: [
      { role: "system", content: "要約" },
      { role: "user", content: "前の依頼" },
      { role: "assistant", content: "前の応答" },
      { role: "user", content: "本文" },
    ],
    thinking: null,
    effort: null,
    reasoningEnabled: null,
    reasoningEffort: null,
    model: "inline-model",
    apiVariant: "completion",
    provider: "ai-novelist",
    endpointId: null,
    auditContext: { ...args.auditContext, pathId: "ab_inline" },
  };

  it.each([false, true])("門 %s で元の引数を一度だけ送る", async (open) => {
    const native = vi
      .fn<NonNullable<NapiBackendLike["sendInlineAiStream"]>>()
      .mockResolvedValue(undefined);
    const base = { sendInlineAiStream: native } as unknown as NapiBackendLike;
    const run = vi.fn(runRoundTrip);
    const routed = singleShotAgentBackend(base, open, run);
    const settings = { provider: "openai" };
    const original = structuredClone(request);
    await routed.sendInlineAiStream!(request, settings, "fixture");
    expect(run).toHaveBeenCalledTimes(open ? 1 : 0);
    if (open) {
      expect(run.mock.calls[0][0]).toMatchObject({
        mode: "stream",
        settingsProvider: "openai",
        request: original,
      });
    } else {
      expect(routed).toBe(base);
    }
    expect(native).toHaveBeenCalledExactlyOnceWith(
      original,
      settings,
      "fixture",
    );
    expect(native.mock.calls[0][0]).toBe(request);
  });

  it("テキスト以外の履歴は SDK に渡さない", async () => {
    const native = vi.fn(async () => undefined);
    const run = vi.fn();
    const routed = singleShotAgentBackend(
      { sendInlineAiStream: native } as unknown as NapiBackendLike,
      true,
      run,
    );
    await expect(
      routed.sendInlineAiStream!(
        { ...request, messages: [{ ...request.messages[0], parts: [] }] },
        {},
        "fixture",
      ),
    ).rejects.toThrow("invalid messages for send_inline_ai_stream");
    expect(run).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  });

  it("Native の失敗をそのまま返し、再送せず tap を解除する", async () => {
    const error = new Error("inline failed");
    const native = vi.fn().mockRejectedValue(error);
    const run = vi.fn(runRoundTrip);
    const routed = singleShotAgentBackend(
      { sendInlineAiStream: native } as unknown as NapiBackendLike,
      true,
      run,
    );
    await expect(
      routed.sendInlineAiStream!(request, {}, "fixture"),
    ).rejects.toBe(error);
    expect(run).toHaveBeenCalledOnce();
    expect(native).toHaveBeenCalledOnce();
    expect(mainRoundTripStreamTap.size()).toBe(0);
  });
});

describe("会話の逐次切替", () => {
  const request = {
    streamId: "stream-1",
    messages: [{ role: "user", content: "質問" }],
  };

  it.each([false, true])("門 %s で Native の引数を保つ", async (open) => {
    const native = vi.fn(
      async (_args: unknown, _settings: unknown, _apiKey: string) => undefined,
    );
    const abort = vi.fn(async () => true);
    const backend = {
      sendChatMessageStream: native,
      abortChatStream: abort,
    } as unknown as NapiBackendLike;
    const run = vi.fn(async (input: Parameters<SingleShotRoundTrip>[0]) => {
      expect(input.mode).toBe("stream");
      const response = await input.send(input.request, {
        signal: input.signal,
      });
      expect(response).toEqual({ blocks: [], stopReason: "end_turn" });
    });
    const routed = streamShotBackend(backend, open, run as never);

    await routed.sendChatMessageStream(request, { provider: "ollama" }, "key");
    expect(native).toHaveBeenCalledTimes(1);
    expect(native.mock.calls[0]?.[0]).toBe(request);
    expect(await routed.abortChatStream("stream-1")).toBe(true);
    expect(abort).toHaveBeenCalledExactlyOnceWith("stream-1");
    expect(run).toHaveBeenCalledTimes(open ? 1 : 0);
    expect(mainRoundTripStreamTap.size()).toBe(0);
  });

  it("逐次本文の余分な key を Native と逐次経路へ渡さない", async () => {
    const native = vi.fn(async () => undefined);
    const run = vi.fn();
    const routed = streamShotBackend(
      { sendChatMessageStream: native } as unknown as NapiBackendLike,
      true,
      run as never,
    );

    await expect(
      routed.sendChatMessageStream(
        {
          streamId: "stream-1",
          messages: [{ role: "user", content: "質問", parts: [] }],
        },
        {},
        "key",
      ),
    ).rejects.toThrow("invalid messages for send_chat_message_stream");
    expect(run).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  });
});

describe("単発の 1 往復は Native の引数を保つ", () => {
  it.each([
    [
      "段つき",
      { stage: "chronicle", messages: [{ role: "user", content: "段" }] },
    ],
    [
      "A/B",
      {
        messages: [{ role: "user", content: "比較" }],
        provider: "openai-compatible",
        apiVariant: "slot-variant",
        endpointId: "slot-endpoint",
      },
    ],
    ["要約", { messages: [{ role: "user", content: "要約" }], summary: true }],
  ])("%s の引数と応答を維持する", async (_family, args) => {
    const nativeResponse = JSON.stringify({ blocks: [{ text: "応答" }] });
    const settings = { provider: "fixture-provider" };
    const apiKey = "fixture-key";
    const direct = vi.fn(async () => nativeResponse);
    const wrapped = singleShotBackend(
      { sendChatMessage: direct } as unknown as NapiBackendLike,
      true,
      async (input) => input.send(input.request, { signal: input.signal }),
    );
    const result = await wrapped.sendChatMessage!(args, settings, apiKey);
    expect(direct).toHaveBeenCalledOnce();
    expect(direct).toHaveBeenCalledWith(args, settings, apiKey);
    expect(result).toBe(nativeResponse);
    expect(createHash("sha256").update(result).digest("hex")).toBe(
      createHash("sha256").update(nativeResponse).digest("hex"),
    );
  });
});
