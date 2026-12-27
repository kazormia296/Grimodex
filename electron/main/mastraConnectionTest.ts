import type { NapiBackendLike } from "../shared/ipcContract.js";
import { isRecord } from "./agentToolInputDigest.js";
import { runMastraConnectionTest } from "./mastraAgentLoader.js";

export function isConnectionTest(args: unknown): boolean {
  return (
    isRecord(args) &&
    isRecord(args.auditContext) &&
    args.auditContext.pathId === "ai_connection_test"
  );
}

// 既存の IPC 検査と鍵解決を通し、旧 N-API へのフォールバックは持たない。
export function connectionTestBackend(
  backend: NapiBackendLike,
): NapiBackendLike {
  const test: NapiBackendLike["testAiConnection"] = async (
    args,
    settings,
    apiKey,
  ) => {
    if (
      !isRecord(args) ||
      typeof args.provider !== "string" ||
      !isConnectionTest(args)
    ) {
      throw new Error("AI_CONNECTION_TEST_AUDIT_REQUIRED");
    }
    const {
      provider,
      model,
      endpointId,
      apiVariant,
      auditContext,
      callerIdentity,
    } = args;
    return runMastraConnectionTest(
      provider,
      ({ messages, requestMaxOutputTokens }) =>
        backend.sendChatMessage(
          {
            provider,
            model,
            endpointId,
            apiVariant,
            auditContext,
            callerIdentity,
            messages,
            requestMaxOutputTokens,
          },
          settings,
          apiKey,
        ),
    );
  };
  return new Proxy(backend, {
    get(target, property) {
      if (property === "testAiConnection") return test;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
