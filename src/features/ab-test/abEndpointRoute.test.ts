import { beforeEach, describe, expect, it, vi } from "vitest";

// A/B の枠の接続先が、枠の正規化・dispatcher・送信の引数・監査の request まで届くかを
// 実物の経路で確かめる。置き換えるのは IPC (invoke)、監査 API、usage 記録だけ。
const invokeMock = vi.hoisted(() =>
  vi.fn(async () => ({
    blocks: [{ type: "text", content: "合成の応答" }],
    stopReason: "end_turn",
    inputTokens: 1,
    outputTokens: 1,
  })),
);
const beginMock = vi.hoisted(() =>
  vi.fn(async (input: Record<string, unknown>) => ({
    ...input,
    expectedWorkspacePath: "/workspace",
    operationId: input.operationId ?? "operation-test",
    executionId: "execution-test",
    parentExecutionId: null,
    startedAt: 1,
  })),
);
const recordUsageMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri", () => ({
  invoke: invokeMock,
  isIpcLifecycleCancellation: () => false,
}));
vi.mock("@/runtime/runtimeDocumentTarget", () => ({
  readDocumentRuntimeTarget: () => null,
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: beginMock,
  markAiAuditDispatched: vi.fn(async () => undefined),
  completeAiAuditExecution: vi.fn(async () => undefined),
  failAiAuditExecution: vi.fn(async () => undefined),
  cancelAiAuditExecution: vi.fn(async () => undefined),
  skipAiAuditExecution: vi.fn(async () => undefined),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: recordUsageMock,
}));

import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS, type AiProvider } from "@/features/chat/types";
import { createChatAbDispatcher } from "./abDispatchers";
import { normalizeAbConfig } from "./abConfig";
import type { AbDispatchContext, AbMessage } from "./abHarness";

const MESSAGES: AbMessage[] = [{ role: "user", content: "合成の文" }];
const CONTEXT: AbDispatchContext = {
  operationId: "operation-test",
  projectId: "p1",
  expectedWorkspacePath: "/workspace",
  slotIndex: 1,
  configFingerprint: "fnv1a32:00000000",
};
const ENDPOINTS = [
  { id: "endpoint-a", label: "A", baseUrl: "http://a.example/v1" },
  { id: "endpoint-b", label: "B", baseUrl: "http://b.example/v1" },
];

function useSettings(provider: AiProvider) {
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider,
      model: "local-model",
      openaiCompatibleEndpoints: ENDPOINTS,
      activeOpenaiCompatibleEndpointId: "endpoint-a",
    },
  });
}

describe("A/B の枠の接続先は送信の経路まで届く", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettings("openai-compatible");
  });

  it("提供元を既定のまま選んだ接続先とモデルは、送信と監査の経路に選んだ接続先で載る", async () => {
    const config = normalizeAbConfig(
      { model: "model-b", endpointId: "endpoint-b" },
      true,
      "openai-compatible",
    );

    const res = await createChatAbDispatcher("p1")(MESSAGES, config, CONTEXT);

    expect(res).toEqual({ ok: true, text: "合成の応答" });
    expect(invokeMock).toHaveBeenCalledWith(
      "send_chat_message",
      expect.objectContaining({ model: "model-b", endpointId: "endpoint-b" }),
    );
    expect(beginMock).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          auditMetadata: expect.objectContaining({
            routeObservation: expect.objectContaining({
              rendererEndpointIdSnapshot: "endpoint-b",
            }),
          }),
        }),
      }),
    );
  });

  it("既定の提供元が互換でない時は、枠に残った接続先を送らず送信は成功する", async () => {
    useSettings("openai");
    const config = normalizeAbConfig(
      { model: "model-b", endpointId: "endpoint-b" },
      true,
      "openai",
    );

    const res = await createChatAbDispatcher("p1")(MESSAGES, config, CONTEXT);

    expect(res).toEqual({ ok: true, text: "合成の応答" });
    expect(invokeMock).toHaveBeenCalledWith(
      "send_chat_message",
      expect.objectContaining({ provider: "openai", endpointId: null }),
    );
  });

  it("基準の枠は、既定の提供元が互換なら既定の接続先で送る", async () => {
    const config = normalizeAbConfig({}, true, "openai-compatible");

    await createChatAbDispatcher("p1")(MESSAGES, config, CONTEXT);

    expect(invokeMock).toHaveBeenCalledWith(
      "send_chat_message",
      expect.objectContaining({
        provider: "openai-compatible",
        endpointId: "endpoint-a",
      }),
    );
  });

  it("提供元を互換と明示した枠は、既定の提供元が別でも選んだ接続先で送る", async () => {
    useSettings("openai");
    const config = normalizeAbConfig(
      {
        provider: "openai-compatible",
        model: "model-b",
        endpointId: "endpoint-b",
      },
      true,
      "openai",
    );

    await createChatAbDispatcher("p1")(MESSAGES, config, CONTEXT);

    expect(invokeMock).toHaveBeenCalledWith(
      "send_chat_message",
      expect.objectContaining({
        provider: "openai-compatible",
        endpointId: "endpoint-b",
      }),
    );
  });

  it("互換以外を明示した枠は、既定の提供元が互換でも接続先を送らない", async () => {
    const config = normalizeAbConfig(
      { provider: "openrouter", model: "x/y", endpointId: "endpoint-b" },
      true,
      "openai-compatible",
    );

    await createChatAbDispatcher("p1")(MESSAGES, config, CONTEXT);

    expect(invokeMock).toHaveBeenCalledWith(
      "send_chat_message",
      expect.objectContaining({ provider: "openrouter", endpointId: null }),
    );
  });
});
