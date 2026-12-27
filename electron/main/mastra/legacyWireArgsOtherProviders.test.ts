import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { dispatchInvoke } from "../../shared/ipcContract.js";
import type { NapiBackendLike } from "../../shared/ipcContract.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(
  HERE,
  "__fixtures__",
  "wire-args-legacy-other-providers",
);
const providers = [
  "ollama",
  "openai-compatible",
  "sakana",
  "ai-novelist",
] as const;
const scenes = ["single", "chat-sequential", "inline"] as const;
const shapes = [
  "plain",
  "thinking",
  "output-limit",
  "ollama-endpoint",
  "ab-override",
] as const;
const fakeKey = "";
const context = {
  expectedWorkspacePath: "/fixture/workspace",
  projectId: "fixture-project",
  operationId: "fixture-operation",
  executionId: "fixture-execution",
  parentExecutionId: null,
  pathId: "fixture-path",
};

function request(
  provider: (typeof providers)[number],
  scene: (typeof scenes)[number],
  shape: (typeof shapes)[number],
) {
  const args: Record<string, unknown> = {
    messages: [{ role: "user", content: "fixture prompt" }],
    provider,
    model: "fixture-model",
    endpointId: null,
    expectedOllamaEndpoint: null,
    auditContext: context,
  };
  if (scene !== "single") args.streamId = context.executionId;
  if (shape === "thinking") args.thinking = { type: "enabled" };
  if (shape === "output-limit") args.requestMaxOutputTokens = 123;
  if (shape === "ollama-endpoint" && provider === "ollama") {
    args.expectedOllamaEndpoint = "http://127.0.0.1:11434";
  }
  if (shape === "ab-override" && provider === "openai-compatible") {
    args.endpointId = "fixture-endpoint-b";
  }
  return args;
}

describe("legacy IPC wire argument capture for other providers", () => {
  it("records supported calls through main handlers and labels unsupported shapes", async () => {
    fs.mkdirSync(FIXTURE_DIR, { recursive: true });
    const records: unknown[] = [];
    for (const provider of providers) {
      for (const scene of scenes) {
        for (const shape of shapes) {
          const applicable =
            (shape !== "ollama-endpoint" || provider === "ollama") &&
            (shape !== "ab-override" || provider === "openai-compatible");
          if (!applicable) {
            records.push({ provider, scene, shape, status: "not-applicable" });
            continue;
          }
          const calls: unknown[][] = [];
          const settings = {
            provider,
            model: "fixture-model",
            openaiCompatibleEndpoints: [
              {
                id: "fixture-endpoint-b",
                label: "B",
                baseUrl: "http://127.0.0.1/v1",
              },
            ],
          };
          const backend = {
            getAiSettings: vi.fn().mockResolvedValue(JSON.stringify(settings)),
            sendChatMessage: vi.fn(async (...args: unknown[]) => {
              calls.push(args);
              return JSON.stringify({
                blocks: [{ type: "text", content: "fixture reply" }],
              });
            }),
            sendChatMessageStream: vi.fn(async (...args: unknown[]) => {
              calls.push(args);
            }),
            sendInlineAiStream: vi.fn(async (...args: unknown[]) => {
              calls.push(args);
            }),
          } as unknown as NapiBackendLike;
          const args = request(provider, scene, shape);
          const command =
            scene === "single"
              ? "send_chat_message"
              : scene === "chat-sequential"
                ? "send_chat_message_stream"
                : "send_inline_ai_stream";
          const secrets = {
            resolveApiKeyForRequest: vi.fn(() => fakeKey),
          };
          const result = await dispatchInvoke(command, args, {
            backend,
            shell: {},
            secrets,
          });
          expect(result.ok, `${provider}/${scene}/${shape}`).toBe(true);
          expect(calls).toHaveLength(1);
          records.push({
            provider,
            scene,
            shape,
            status: "captured",
            nativeCall: calls[0],
          });
        }
      }
    }
    fs.writeFileSync(
      path.join(FIXTURE_DIR, "captures.json"),
      `${JSON.stringify(records, null, 2)}\n`,
    );
    expect(records).toHaveLength(
      providers.length * scenes.length * shapes.length,
    );
  });
});
