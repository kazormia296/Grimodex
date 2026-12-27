import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import {
  TERMINAL_AI_AUDIT_EVENT_TYPES,
  type AiAuditEventInput,
} from "../shared/aiAuditEvents.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import type { MastraAgentTurnStartRequest } from "../shared/mastraAgentTurnWire.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import type { BackgroundMemoryRole } from "../shared/mastraBackgroundConsent.js";
import {
  loadMastraForTest,
  type NetworkGuard,
} from "./mastra/agentModel.testSupport.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./mastra/napiMemoryBackend.js";
import { createProfileEgressGate } from "./profileEgress.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => Promise<Envelope>>(),
);
vi.mock("electron", () => ({
  app: { isPackaged: true },
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: handlers.set.bind(handlers) },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: vi.fn(),
  hasPanelWindow: vi.fn(),
  openPanelWindow: vi.fn(),
}));

type Backend = NapiBackendLike &
  NativeMemoryBackend &
  Required<
    Pick<
      NapiBackendLike,
      | "authorMemorySettingSet"
      | "mastraMemoryAppendAuditBatch"
      | "mastraMemoryConsentAccept"
      | "mastraMemoryConsentStatus"
      | "projectCreate"
      | "shutdownWorkspaceLifecycle"
    >
  >;
const addonPath = path.join(
  __dirname,
  "..",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addonPath) as {
  Backend: new (appData: string) => Backend;
};
const productJourney = "../scripts/mastra-agent-turn-product-journey.mjs";
let guard: NetworkGuard;
let root: string | undefined;
let openedNative: Backend | undefined;

beforeAll(async () => {
  ({ guard } = await loadMastraForTest());
});

afterAll(() => {
  guard?.restore();
});

afterEach(async () => {
  const directory = root;
  const backend = openedNative;
  root = undefined;
  openedNative = undefined;
  try {
    await backend?.shutdownWorkspaceLifecycle();
    expect(guard.external()).toEqual([]);
  } finally {
    handlers.clear();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function readTerminals(
  native: Backend,
  workspacePath: string,
  projectId: string,
  executionId: string,
) {
  const { events, nextAfterSequence } = JSON.parse(
    await native.aiAuditReadSnapshot(
      workspacePath,
      projectId,
      undefined,
      undefined,
      undefined,
    ),
  ) as { events: AiAuditEventInput[]; nextAfterSequence: number | null };
  expect(nextAfterSequence).toBeNull();
  return events.filter(
    (row) =>
      row.executionId === executionId &&
      TERMINAL_AI_AUDIT_EVENT_TYPES.has(row.eventType),
  );
}

async function exerciseTerminal(
  role: BackgroundMemoryRole,
  cause: "quit" | "workspace-switch",
) {
  root = await mkdtemp(path.join(os.tmpdir(), "grimodex-mastra-terminal-"));
  const canonicalRoot = await realpath(root);
  const appData = path.join(canonicalRoot, "app-data");
  const oldWorkspace = path.join(canonicalRoot, "old");
  const newWorkspace = path.join(canonicalRoot, "new");
  await mkdir(appData);
  const native = new Backend(appData);
  openedNative = native;
  const profile = await createProfileEgressGate(native);
  const initialOpen = await native.openWorkspace(oldWorkspace);
  expect(JSON.parse(initialOpen)).toMatchObject({ status: "ready" });
  profile.observeWorkspaceOpenResult?.(initialOpen, oldWorkspace);

  const { startRequest } = (await import(productJourney)) as {
    startRequest: (changes: {
      projectId: string;
    }) => MastraAgentTurnStartRequest;
  };
  const projectId = randomUUID();
  const request = startRequest({ projectId });
  const now = new Date().toISOString();
  await native.projectCreate({
    projectId,
    requestId: randomUUID(),
    sessionId: "terminal-receipt-fixture",
    eventUid: randomUUID(),
    origin: "human",
    title: "Terminal receipt fixture",
    createdAt: now,
    updatedAt: now,
  });
  await native.authorMemorySettingSet(oldWorkspace, projectId, {
    key: "observationalMemory",
    value: true,
  });
  const { provider, model } = request.route;
  const selection = { provider, model };
  const { identity } = JSON.parse(
    await native.mastraMemoryConsentStatus(role, selection),
  );
  await native.mastraMemoryConsentAccept(role, selection, identity);

  const sequence: string[] = [];
  let quitTerminals: AiAuditEventInput[] | undefined;
  const dispatched = deferred<string>();
  const providerReply = deferred<string>();
  const terminalPending = deferred<void>();
  const allowTerminal = deferred<void>();
  const runtimeSettled = deferred<void>();
  const reply = JSON.stringify({
    blocks: [{ type: "text", content: "synthetic" }],
    stopReason: "end_turn",
  });
  const backend = new Proxy(native, {
    get(target, name) {
      if (name === "sendAgentMessage") {
        return () => {
          throw new Error("unexpected foreground dispatch");
        };
      }
      if (name === "sendChatMessage") {
        return (args: AgentWireArgs) => {
          dispatched.resolve(args.auditContext.executionId);
          return providerReply.promise;
        };
      }
      if (name === "mastraMemoryAppendAuditBatch") {
        const append: Backend["mastraMemoryAppendAuditBatch"] = async (
          workspace,
          project,
          events,
          selection,
        ) => {
          const terminal = (events as AiAuditEventInput[]).find(
            (event) => event.eventType === "execution.failed",
          );
          if (terminal) {
            terminalPending.resolve();
            await allowTerminal.promise;
          }
          const receipt = await target.mastraMemoryAppendAuditBatch(
            workspace,
            project,
            events,
            selection,
          );
          if (terminal && JSON.parse(receipt).insertedCount > 0) {
            sequence.push("terminal committed");
            if (cause === "quit") {
              quitTerminals = await readTerminals(
                target,
                workspace,
                project,
                terminal.executionId,
              );
            }
          }
          return receipt;
        };
        return append;
      }
      if (name === "openWorkspace" || name === "shutdownWorkspaceLifecycle") {
        return async (workspace: string) => {
          sequence.push(`${name} requested`);
          const result = await (name === "openWorkspace"
            ? target.openWorkspace(workspace)
            : target.shutdownWorkspaceLifecycle());
          sequence.push(`${name} completed`);
          return result;
        };
      }
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { createAgentLanguageModel } =
    await import("./mastra/agentLanguageModel.js");
  const { createMastraTurnOwner } = await import("./mastraTurnOwner.js");
  const owner = createMastraTurnOwner({
    open: true,
    backend,
    profile,
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "synthetic" },
    appVersion: "0.0.0-test",
    memoryOwner: new MemoryRuntimeOwner(backend),
    memoryRunRecorder: { resolveMastraMemoryRun: () => "trusted-run" },
    loadRuntime: async () => ({
      createMastraAgentRuntime: () => ({
        async runTurn(input) {
          // Dispatch the selected summary adapter on demand.
          try {
            const summary =
              input.memory?.summary?.[
                role === "memory_observer" ? "observer" : "reflector"
              ];
            if (!summary) throw new Error(`missing ${role} summary adapter`);
            const { model } = createAgentLanguageModel({
              audit: summary.audit,
              send: summary.send,
              assertSendAllowed: summary.assertSendAllowed,
              originalTools: [],
              fixedRequestOptions: {
                route: summary.route,
                systemCacheSegments: null,
                systemVolatileTail: null,
              },
            });
            await model.doGenerate({
              prompt: [
                {
                  role: "user",
                  content: [{ type: "text", text: "synthetic" }],
                },
              ],
              abortSignal: input.signal,
            });
          } finally {
            runtimeSettled.resolve();
          }
        },
      }),
    }),
  });
  const sender = Object.assign(new EventEmitter(), {
    id: 93,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const context = {
    sender,
    win: Object.assign(new EventEmitter(), {
      id: 94,
      isDestroyed: () => false,
      webContents: sender,
    }),
    callerIdentity: profile.issueCallerIdentity(sender.id),
  };

  let stop: () => Promise<unknown>;
  if (cause === "workspace-switch") {
    const { registerIpcRouter } = await import("./ipc.js");
    registerIpcRouter(
      backend,
      {},
      undefined,
      undefined,
      { active: false },
      profile,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      owner,
    );
    const invoke = handlers.get(IPC.invoke);
    if (!invoke) throw new Error("missing workspace invoke handler");
    stop = async () => {
      const envelope = await invoke({ sender }, "open_workspace", {
        path: newWorkspace,
      });
      expect(envelope).toMatchObject({ ok: true, value: { status: "ready" } });
    };
  } else {
    stop = () =>
      owner.shutdown().then(() => backend.shutdownWorkspaceLifecycle());
  }

  const turn = owner.start(context, request).catch((error: unknown) => error);
  let executionId: string | undefined;
  let stopping: Promise<unknown> | undefined;
  try {
    executionId = await Promise.race([
      dispatched.promise,
      turn.then((result) => {
        const reason =
          result instanceof Error ? result.message : JSON.stringify(result);
        throw new Error(`turn ended before dispatch: ${reason}`);
      }),
    ]);
    stopping = stop();
    await Promise.race([terminalPending.promise, stopping]);
    // Let an unblocked lifecycle call reach the Native boundary while the append is held.
    await setImmediate();
    const beforeAppend = [...sequence];
    allowTerminal.resolve();
    await stopping;
    expect(beforeAppend).toEqual([]);

    expect(await turn).toMatchObject({
      message: `MASTRA_AGENT_TURN_ABORTED: ${cause}`,
    });
    providerReply.resolve(reply);
    await runtimeSettled.promise;

    let terminals = quitTerminals ?? [];
    if (cause === "workspace-switch") {
      expect(
        await readTerminals(native, newWorkspace, projectId, executionId),
      ).toHaveLength(0);
      expect(
        JSON.parse(await native.openWorkspace(oldWorkspace)),
      ).toMatchObject({ status: "ready" });
      terminals = await readTerminals(
        native,
        oldWorkspace,
        projectId,
        executionId,
      );
    }
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({
      eventType: "execution.failed",
      executionId,
      pathId: role,
      payload: {
        remoteOutcome: "unknown",
        responseObserved: false,
        error: {
          message: `main agent turn ended without an observed provider outcome: ${cause}`,
        },
      },
    });
    const operation =
      cause === "quit" ? "shutdownWorkspaceLifecycle" : "openWorkspace";
    expect(sequence).toEqual([
      "terminal committed",
      `${operation} requested`,
      `${operation} completed`,
    ]);
  } finally {
    allowTerminal.resolve();
    providerReply.resolve(reply);
    await Promise.allSettled([
      stopping,
      owner.shutdown(),
      turn,
      executionId === undefined ? undefined : runtimeSettled.promise,
    ]);
  }
}

it.each(["memory_observer", "memory_reflector"] as const)(
  "persists the %s terminal before Native shutdown",
  async (role) => exerciseTerminal(role, "quit"),
);

it("persists the observer terminal in the previous workspace before Native opens the next", async () => {
  await exerciseTerminal("memory_observer", "workspace-switch");
});
