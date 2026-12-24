import { afterAll, expect, it, vi } from "vitest";
import {
  COUNTS,
  exerciseSummary,
  summaryTraces,
} from "../shared/authorDeclarationOutputs.testSupport.js";
import { loadMastraForTest } from "./mastra/agentModel.testSupport.js";
import type { AgentAuditRequest } from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./mastra/napiMemoryBackend.js";
import { fixture, projectId } from "./mastraTurnOwner.stopWrite.testSupport.js";

const { guard } = await loadMastraForTest();
afterAll(() => guard.restore());

it.each(["observer", "reflector"] as const)(
  "keeps the summary out of the %s background send",
  async (name) => {
    const h = fixture([], "", {
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      memoryRunRecorder: { resolveMastraMemoryRun: () => "trusted-run" },
      loadRuntime: async () => {
        const runtime = await import("./mastra/agentRuntime.js");
        return {
          createMastraAgentRuntime(options) {
            const main = runtime.createMastraAgentRuntime(options);
            return {
              async runTurn({ memory, ...input }) {
                const role = memory?.summary?.[name];
                if (!role) throw new Error(`missing ${name}`);
                await role.assertSendAllowed({ sendIndex: 0, previous: null });
                const request = {
                  messages: [
                    { role: "system", content: input.instructions },
                    { role: "user", content: "MEMORY-SAMPLE" },
                  ],
                  tools: [],
                  ...role.route,
                  systemCacheSegments: input.systemCacheSegments,
                  systemVolatileTail: input.systemVolatileTail,
                } as AgentAuditRequest;
                const handle = await role.audit.begin(request);
                await role.audit.dispatched(handle);
                const response = await role.send(
                  { ...request, auditContext: handle.auditContext },
                  { signal: input.signal },
                );
                await role.audit.complete(handle, {
                  response,
                  usage: {
                    inputTokens: 1,
                    outputTokens: 1,
                    cacheReadTokens: null,
                    cacheWriteTokens: null,
                    cost: null,
                    stopReason: response.stopReason,
                  },
                });
                await main.runTurn(input);
              },
            };
          },
        };
      },
    });
    const sendChatMessage = vi.fn(async () =>
      JSON.stringify({
        blocks: [{ type: "text", content: "ok" }],
        stopReason: "end_turn",
      }),
    );
    Object.assign(h.backend, {
      authorMemorySettingsGet: async () =>
        JSON.stringify({
          observationalMemory: true,
          semanticRecall: false,
          workingMemory: true,
          memoryModel: "background-model",
        }),
      mastraMemoryAuthorizeSend: async () => {},
      mastraMemoryAppendAuditBatch: async () =>
        JSON.stringify({ insertedCount: 1 }),
      sendChatMessage,
    });
    await exerciseSummary(projectId, { backend: h.backend });
    expect(sendChatMessage.mock.calls).toHaveLength(0);
    await h.run();
    expect(guard.external()).toEqual([]);
    const text = JSON.stringify(sendChatMessage.mock.calls);
    expect(text).toContain(`memory_${name}`);
    expect(text).toContain("MEMORY-SAMPLE");
    expect(summaryTraces(text, COUNTS)).toEqual([]);
  },
  20_000,
);
