import { expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { connectionTestBackend } from "./mastraConnectionTest.js";
import { generateConnectionTest } from "./mastra/agentRuntime.js";
import * as mastraLoader from "./mastraAgentLoader.js";

it("門が開いたら Anthropic の失敗文に提供元の本文を含める", async () => {
  const load = vi
    .spyOn(mastraLoader, "loadMastraConnectionTest")
    .mockReturnValue(generateConnectionTest);
  const providerBody =
    '{"type":"authentication_error","message":"invalid key"}';
  const failure = `AI request failed (401): ${providerBody}`;
  const sendChatMessage = vi
    .fn<NonNullable<NapiBackendLike["sendChatMessage"]>>()
    .mockRejectedValue(new Error(failure));
  const backend = connectionTestBackend(
    { sendChatMessage } as unknown as NapiBackendLike,
    true,
  );

  await expect(
    backend.testAiConnection?.(
      {
        provider: "anthropic",
        model: "probe",
        auditContext: { pathId: "ai_connection_test" },
      },
      {},
      "fixture",
    ),
  ).rejects.toMatchObject({ message: failure });
  expect(load).toHaveBeenCalledWith(true);
  expect(sendChatMessage).toHaveBeenCalledOnce();
});

it("引数が object でない道具を返した接続の確認は失敗にする", async () => {
  const blocks = [
    { type: "tool_use", id: "call", name: "list_events", input: "x" },
  ];
  await expect(
    generateConnectionTest("anthropic", async () =>
      JSON.stringify({ blocks, stopReason: "tool_use" }),
    ),
  ).rejects.toThrow(/malformed tool_use block/);
});

it("門が閉なら callerIdentity を列挙不可のまま元の引数を渡す", async () => {
  const callerIdentity = { senderId: 42 };
  const args = Object.defineProperty(
    {
      provider: "openai",
      model: "probe",
      auditContext: { pathId: "ai_connection_test" },
    },
    "callerIdentity",
    { value: callerIdentity, enumerable: false, configurable: true },
  );
  const legacy = vi
    .fn<NonNullable<NapiBackendLike["testAiConnection"]>>()
    .mockResolvedValue("legacy");
  const backend = connectionTestBackend(
    { testAiConnection: legacy } as unknown as NapiBackendLike,
    false,
  );
  await backend.testAiConnection?.(args, {}, "fixture");
  expect(legacy).toHaveBeenCalledOnce();
  const [received] = legacy.mock.calls[0];
  expect(received).toBe(args);
  expect(Object.getOwnPropertyDescriptor(received, "callerIdentity")).toEqual({
    value: callerIdentity,
    enumerable: false,
    configurable: true,
    writable: false,
  });
});
