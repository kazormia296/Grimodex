import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  buildAiAuditBeginEvents,
  buildAiAuditDispatchedEvent,
} from "../shared/aiAuditEvents.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { generateConnectionTest } from "./mastra/agentRuntime.js";
import * as mastraLoader from "./mastraAgentLoader.js";
import { connectionTestBackend } from "./mastraConnectionTest.js";

const { Backend } = createRequire(import.meta.url)(
  "../native/grimodex-node/grimodex-node.node",
) as { Backend: new (appData: string) => NapiBackendLike };

it.each([undefined, "responses"])(
  "OpenAI 互換 (%s) の要求・応答・監査本文は門の開閉で変わらない",
  async (apiVariant) => {
    const root = mkdtempSync(join(tmpdir(), "grimodex-connection-"));
    const appData = join(root, "app-data");
    mkdirSync(appData);
    const backend = new Backend(appData);
    const requests: { path?: string; body: string }[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ path: req.url, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
    });
    const load = vi
      .spyOn(mastraLoader, "loadMastraConnectionTest")
      .mockReturnValue(generateConnectionTest);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      const workspace = join(root, "workspace");
      await backend.openWorkspace(workspace);
      const expectedWorkspacePath = realpathSync(workspace);
      const route = {
        provider: "openai-compatible",
        model: "probe",
        endpointId: "local",
        apiVariant,
      };
      const settings = {
        provider: "openai",
        model: "default",
        ollamaEndpoint: "http://127.0.0.1:1",
        openaiCompatibleEndpoints: [
          { id: "local", baseUrl: `http://127.0.0.1:${address.port}/v1` },
        ],
        activeOpenaiCompatibleEndpointId: "local",
      };
      const probe = async (open: boolean) => {
        const auditContext = {
          expectedWorkspacePath,
          executionId: `connection-${open}`,
          operationId: `operation-${open}`,
          parentExecutionId: null,
          pathId: "ai_connection_test",
        };
        const context = { ...auditContext, appVersion: "test" };
        await backend.aiAuditAppendBatch(expectedWorkspacePath, null, [
          ...buildAiAuditBeginEvents(
            context,
            { request: { messages: [] } },
            Date.now(),
          ),
          buildAiAuditDispatchedEvent(context, {}, Date.now()),
        ]);
        const reply = await connectionTestBackend(backend, open)
          .testAiConnection!({ ...route, auditContext }, settings, "");
        expect(requests).toHaveLength(1);
        const request = requests.pop()!;
        const { events } = JSON.parse(
          await backend.aiAuditReadSnapshot(
            expectedWorkspacePath,
            null,
            0,
            undefined,
            100,
          ),
        ) as {
          events: {
            eventId: string;
            executionId: string;
            payload: { request: { body: unknown } };
          }[];
        };
        const effective = events.filter(
          (event) =>
            event.executionId === auditContext.executionId &&
            event.eventId.startsWith("native-effective-request:"),
        );
        expect(effective).toHaveLength(1);
        const body = effective[0].payload.request.body;
        expect(body).toEqual(JSON.parse(request.body));
        return { request, reply, body };
      };
      const closed = await probe(false);
      expect(closed.request.path).toBe("/v1/chat/completions");
      expect(closed.reply).toBe("OK");
      expect(await probe(true)).toEqual(closed);
      expect(load).toHaveBeenCalledExactlyOnceWith(true);
    } finally {
      load.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const result = await backend.shutdownWorkspaceLifecycle!();
      expect(JSON.parse(result).status).toBe("closed");
      rmSync(root, { recursive: true, force: true });
    }
  },
);
