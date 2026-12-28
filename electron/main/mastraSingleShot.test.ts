import fs from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { singleShotAgentBackend } from "./mastraSingleShot.js";
import { runRoundTrip } from "./mastra/agentRuntime.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { SingleShotRoundTrip } from "./mastraSingleShot.js";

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
      return;
    }
    expect(text).not.toContain("singleShotRoundTrip");
  });
});
