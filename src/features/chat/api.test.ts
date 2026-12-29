import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(),
}));

const runtimeTargetMock = vi.hoisted(() => vi.fn((): "web" | null => null));
vi.mock("@/runtime/runtimeDocumentTarget", () => ({
  readDocumentRuntimeTarget: runtimeTargetMock,
}));

vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input: Record<string, unknown>) => ({
    ...input,
    expectedWorkspacePath: "/workspace",
    operationId: "operation-test",
    executionId: "execution-test",
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(async () => undefined),
  completeAiAuditExecution: vi.fn(async () => undefined),
  failAiAuditExecution: vi.fn(async () => undefined),
}));

import { invoke } from "@/lib/tauri";
import {
  beginAiAuditExecution,
  completeAiAuditExecution,
  failAiAuditExecution,
  markAiAuditDispatched,
} from "@/features/ai-audit/api";
const mockInvoke = vi.mocked(invoke);
const mockBeginAiAuditExecution = vi.mocked(beginAiAuditExecution);
const mockMarkAiAuditDispatched = vi.mocked(markAiAuditDispatched);

import {
  getAiSettings,
  saveAiSettings,
  setModelInfoAutoUpdate,
  saveApiKey,
  hasApiKey,
  deleteApiKey,
  testAiConnection,
  listAiModels,
} from "./api";
import type { AiSettings } from "./types";

describe("chat/api", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeTargetMock.mockReturnValue(null);
  });

  describe("getAiSettings", () => {
    it("invokes get_ai_settings command", async () => {
      const settings = {
        provider: "openrouter",
        model: "gpt-4",
        ollamaEndpoint: "http://localhost:11434",
      };
      mockInvoke.mockResolvedValueOnce(settings);

      const result = await getAiSettings();
      expect(mockInvoke).toHaveBeenCalledWith("get_ai_settings");
      expect(result).toEqual(settings);
    });
  });

  describe("saveAiSettings", () => {
    it("invokes save_ai_settings with settings payload", async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      const settings: AiSettings = {
        provider: "openai",
        model: "gpt-4o",
        ollamaEndpoint: "http://localhost:11434",
        thinkingEnabled: true,
        openaiCompatible: { baseUrl: "" },
      };

      await saveAiSettings(settings);
      expect(mockInvoke).toHaveBeenCalledWith("save_ai_settings", {
        settings,
      });
    });
  });

  describe("setModelInfoAutoUpdate", () => {
    it("この項目だけを持つ save_ai_settings で明示的に切り替える（完全な設定は載せない）", async () => {
      mockInvoke.mockResolvedValue(undefined);

      await setModelInfoAutoUpdate(false);
      expect(mockInvoke).toHaveBeenLastCalledWith("save_ai_settings", {
        settings: { modelInfoAutoUpdate: false },
      });
      await setModelInfoAutoUpdate(true);
      expect(mockInvoke).toHaveBeenLastCalledWith("save_ai_settings", {
        settings: { modelInfoAutoUpdate: true },
      });
    });

    it("保存に失敗したら reject する", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("write failed"));
      await expect(setModelInfoAutoUpdate(false)).rejects.toThrow(
        "write failed",
      );
    });
  });

  describe("saveApiKey", () => {
    it("invokes save_api_key with provider and key", async () => {
      mockInvoke.mockResolvedValueOnce(undefined);

      await saveApiKey("openrouter", "sk-or-test-123");
      expect(mockInvoke).toHaveBeenCalledWith("save_api_key", {
        provider: "openrouter",
        key: "sk-or-test-123",
        endpointId: null,
      });
    });
  });

  describe("hasApiKey", () => {
    it("returns true when a key exists (without exposing the key)", async () => {
      mockInvoke.mockResolvedValueOnce(true);

      const result = await hasApiKey("openrouter");
      expect(mockInvoke).toHaveBeenCalledWith("has_api_key", {
        provider: "openrouter",
        endpointId: null,
      });
      expect(result).toBe(true);
    });

    it("returns false when no key exists", async () => {
      mockInvoke.mockResolvedValueOnce(false);

      const result = await hasApiKey("openai");
      expect(result).toBe(false);
    });
  });

  describe("deleteApiKey", () => {
    it("invokes delete_api_key with provider", async () => {
      mockInvoke.mockResolvedValueOnce(undefined);

      await deleteApiKey("anthropic");
      expect(mockInvoke).toHaveBeenCalledWith("delete_api_key", {
        provider: "anthropic",
        endpointId: null,
      });
    });
  });

  describe("testAiConnection", () => {
    it.each([
      ["openai", 1024],
      ["sakana", 1024],
      ["ai-novelist", 32],
    ] as const)(
      "%s の接続テストの監査と送信順を保つ",
      async (provider, limit) => {
        mockInvoke.mockResolvedValueOnce("Connection OK");
        await testAiConnection(provider, "probe");
        expect(mockBeginAiAuditExecution).toHaveBeenCalledWith(
          expect.objectContaining({
            pathId: "ai_connection_test",
            request: expect.objectContaining({
              messages: [
                { role: "user", content: "Reply with exactly: Connection OK" },
              ],
              options: expect.objectContaining({ maxOutputTokens: limit }),
            }),
          }),
        );
        expect(mockBeginAiAuditExecution).toHaveBeenCalledBefore(
          mockMarkAiAuditDispatched,
        );
        expect(mockMarkAiAuditDispatched).toHaveBeenCalledBefore(mockInvoke);
        expect(mockInvoke).toHaveBeenCalledBefore(
          vi.mocked(completeAiAuditExecution),
        );
        expect(completeAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ pathId: "ai_connection_test" }),
          expect.objectContaining({ response: { text: "Connection OK" } }),
        );
      },
    );

    it("接続テストの送信に失敗した場合は同じ監査に記録する", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("busy"));
      await expect(testAiConnection("anthropic", "probe")).rejects.toThrow(
        "busy",
      );
      expect(mockInvoke).toHaveBeenCalledBefore(
        vi.mocked(failAiAuditExecution),
      );
      expect(failAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pathId: "ai_connection_test" }),
        expect.anything(),
      );
      expect(completeAiAuditExecution).not.toHaveBeenCalled();
    });

    it("invokes test_ai_connection and returns result", async () => {
      mockInvoke.mockResolvedValueOnce("Hello! Connection successful.");

      const result = await testAiConnection("openrouter", "gpt-4");
      expect(mockInvoke).toHaveBeenCalledWith("test_ai_connection", {
        provider: "openrouter",
        model: "gpt-4",
        apiVariant: null,
        endpointId: null,
        auditContext: {
          expectedWorkspacePath: "/workspace",
          projectId: null,
          operationId: "operation-test",
          executionId: "execution-test",
          parentExecutionId: null,
          pathId: "ai_connection_test",
        },
      });
      expect(mockBeginAiAuditExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: null,
          pathId: "ai_connection_test",
          captureState: "complete",
          request: expect.objectContaining({
            auditMetadata: {
              purpose: "connection-test",
              scope: "workspace",
              runtimeTarget: "electron",
              providerWireBodyAssemblyBoundary:
                "electron-native-provider-transport",
              effectiveRequestReceiptObservedAtRendererStart: false,
              effectiveRequestReceiptExpected: true,
              effectiveRequestReceiptDurabilityBoundary:
                "native-http-observer-before-send",
            },
          }),
        }),
      );
      expect(result).toBe("Hello! Connection successful.");
    });

    it("correlates a Web connection probe with its final BrowserMock body receipt", async () => {
      runtimeTargetMock.mockReturnValue("web");
      mockInvoke.mockResolvedValueOnce("Connection OK");

      await testAiConnection("anthropic", "claude-4.6-sonnet");

      expect(mockBeginAiAuditExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: null,
          pathId: "ai_connection_test",
          captureState: "complete",
          request: expect.objectContaining({
            auditMetadata: {
              purpose: "connection-test",
              scope: "workspace",
              runtimeTarget: "web",
              providerWireBodyAssemblyBoundary: "browser-ai",
              effectiveRequestReceiptObservedAtRendererStart: false,
              effectiveRequestReceiptExpected: true,
              effectiveRequestReceiptDurabilityBoundary:
                "browser-ai-before-fetch",
            },
          }),
        }),
      );
      expect(mockInvoke).toHaveBeenCalledWith(
        "test_ai_connection",
        expect.objectContaining({
          auditContext: {
            expectedWorkspacePath: "/workspace",
            projectId: null,
            operationId: "operation-test",
            executionId: "execution-test",
            parentExecutionId: null,
            pathId: "ai_connection_test",
          },
        }),
      );
      expect(mockMarkAiAuditDispatched).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          runtimeTarget: "web",
          dispatchBoundary: "before_browser_mock_invoke",
          transportTarget: "browser-mock",
          providerReceiptObserved: false,
          modelDispatched: null,
        }),
      );
    });

    it("propagates error on failure", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("Invalid API key"));

      await expect(testAiConnection("openrouter", "gpt-4")).rejects.toThrow(
        "Invalid API key",
      );
    });
  });

  describe("listAiModels", () => {
    it("invokes list_ai_models and returns model list", async () => {
      const models = [
        { id: "gpt-4", name: "GPT-4" },
        { id: "claude-3", name: "Claude 3" },
      ];
      mockInvoke.mockResolvedValueOnce(models);

      const result = await listAiModels("openrouter");
      expect(mockInvoke).toHaveBeenCalledWith("list_ai_models", {
        provider: "openrouter",
        endpointId: null,
        selectedModelId: null,
        expectedOllamaEndpoint: null,
      });
      expect(result).toEqual(models);
    });

    it("passes an optional selected Ollama model probe", async () => {
      mockInvoke.mockResolvedValueOnce([
        { id: "gemma4:latest", name: "gemma4:latest" },
      ]);

      await listAiModels(
        "ollama",
        null,
        "gemma4:latest",
        "http://127.0.0.1:11434",
      );

      expect(mockInvoke).toHaveBeenCalledWith("list_ai_models", {
        provider: "ollama",
        endpointId: null,
        selectedModelId: "gemma4:latest",
        expectedOllamaEndpoint: "http://127.0.0.1:11434",
      });
    });
  });
});
