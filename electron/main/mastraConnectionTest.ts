import type { NapiBackendLike } from "../shared/ipcContract.js";
import { isRecord } from "./agentToolInputDigest.js";
import { loadMastraConnectionTest } from "./mastraAgentLoader.js";

export function isConnectionTest(args: unknown): boolean {
  return (
    isRecord(args) &&
    isRecord(args.auditContext) &&
    args.auditContext.pathId === "ai_connection_test"
  );
}

// 起動時の判定を保持し、どちらも IPC 検査と鍵解決を通す。失敗時に経路を替えない。
export function connectionTestBackend(
  backend: NapiBackendLike,
  open: boolean,
): NapiBackendLike {
  const legacy = open ? undefined : backend.testAiConnection?.bind(backend);
  if (!open && !legacy) return backend;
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
    const route = {
      provider: args.provider,
      model: args.model,
      endpointId: args.endpointId,
      apiVariant: args.apiVariant,
      auditContext: args.auditContext,
      callerIdentity: args.callerIdentity,
    };
    if (legacy) return legacy(route, settings, apiKey);
    const generate = loadMastraConnectionTest(open);
    return generate(route.provider, ({ messages, requestMaxOutputTokens }) =>
      backend.sendChatMessage(
        { ...route, messages, requestMaxOutputTokens },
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
