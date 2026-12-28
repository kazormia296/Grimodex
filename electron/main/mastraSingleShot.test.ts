import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { singleShotAgentBackend } from "./mastraSingleShot.js";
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
  provider: "provider-a",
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

  it("rejects a message mutation in the round-trip path", async () => {
    const mutated = {
      ...args,
      messages: [{ role: "user", content: "changed" }],
    };
    const send = vi.fn(async () => wire);
    const roundTrip = vi.fn<SingleShotRoundTrip>(
      async ({ request, send: dispatch }) => {
        await dispatch(
          { ...request, messages: mutated.messages } as typeof request,
          {},
        );
      },
    );
    const wrapped = singleShotAgentBackend(backend(send), true, roundTrip);
    await wrapped.sendAgentMessage?.(args, { provider: "provider-a" }, "key");
    expect(() =>
      expect(send).toHaveBeenCalledWith(
        args,
        { provider: "provider-a" },
        "key",
      ),
    ).toThrow();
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
