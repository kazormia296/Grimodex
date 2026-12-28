import { expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { connectionTestBackend } from "./mastraConnectionTest.js";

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
