import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import {
  TERMINAL_AI_AUDIT_EVENT_TYPES,
  type AiAuditEventInput,
} from "../shared/aiAuditEvents.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { MastraAgentTurnStartRequest } from "../shared/mastraAgentTurnWire.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import { loadMastraForTest } from "./mastra/agentModel.testSupport.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { createProfileEgressGate } from "./profileEgress.js";

type NativeBackend = NapiBackendLike &
  Required<
    Pick<
      NapiBackendLike,
      | "projectCreate"
      | "getWorkspaceLifecycleView"
      | "shutdownWorkspaceLifecycle"
    >
  >;
type StartRequest = (
  changes?: Partial<MastraAgentTurnStartRequest>,
) => MastraAgentTurnStartRequest;
const productJourney = "../scripts/mastra-agent-turn-product-journey.mjs";
const addonPath = path.join(
  __dirname,
  "..",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addonPath) as {
  Backend: new (appData: string) => NativeBackend;
};

let root: string | undefined;
let openedNative: NativeBackend | undefined;
afterEach(async () => {
  try {
    await openedNative?.shutdownWorkspaceLifecycle();
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("distinguishes durable quit outcomes at the Main deadline and Native close", async () => {
  const workspaceRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-mastra-quit-audit-"),
  );
  root = workspaceRoot;
  const canonicalRoot = await realpath(workspaceRoot);
  const appData = path.join(canonicalRoot, "app-data");
  await mkdir(appData);
  const native = new Backend(appData);
  openedNative = native;
  const gate = await createProfileEgressGate(native);
  const workspacePath = path.join(canonicalRoot, "workspace");
  gate.observeWorkspaceOpenResult?.(
    await native.openWorkspace(workspacePath),
    workspacePath,
  );
  const { createMastraTurnOwner, MASTRA_TURN_QUIT_BOUND_MS } =
    await import("./mastraTurnOwner.js");
  const { startRequest } = (await import(productJourney)) as {
    startRequest: StartRequest;
  };
  const phases = ["completed", "ambiguous", "start-only"] as const;
  const projectId = randomUUID();
  const requests = phases.map(() => startRequest({ projectId }));
  const now = new Date().toISOString();
  await native.projectCreate({
    projectId,
    requestId: randomUUID(),
    sessionId: "quit-audit-fixture",
    eventUid: randomUUID(),
    origin: "human",
    title: "Synthetic quit audit",
    createdAt: now,
    updatedAt: now,
  });
  const executionIds = new Map<string, string>();
  const heldResponse = deferred<string>();
  const stalledAppend = deferred<void>();
  const appendBlocked = deferred<void>();
  const ambiguousStored = deferred<void>();
  const reply = JSON.stringify({
    blocks: [{ type: "text", content: "synthetic" }],
    stopReason: "end_turn",
  });
  // All successful audit appends go to Native. Only transport and the stalled terminal are simulated.
  const backend = new Proxy(native, {
    get(target, name) {
      if (name === "sendAgentMessage") {
        return async (args: AgentWireArgs) => {
          const index = requests.findIndex(
            (r) => r.chatMessageId === args.chatMessageId,
          );
          const phase = phases[index];
          if (phase === undefined || executionIds.has(phase)) {
            throw new Error("unexpected synthetic dispatch");
          }
          executionIds.set(phase, args.auditContext.executionId);
          return phase === "completed" ? reply : heldResponse.promise;
        };
      }
      if (name === "aiAuditAppendBatch") {
        return async (
          path: string,
          project: string | null,
          events: AiAuditEventInput[],
        ) => {
          const last = events.at(-1);
          if (
            last?.eventType === "execution.failed" &&
            last.executionId === executionIds.get("start-only")
          ) {
            appendBlocked.resolve();
            await stalledAppend.promise;
            throw new Error("synthetic audit append unavailable");
          }
          const result = await target.aiAuditAppendBatch(path, project, events);
          if (
            last?.eventType === "execution.failed" &&
            last.executionId === executionIds.get("ambiguous")
          ) {
            ambiguousStored.resolve();
          }
          return result;
        };
      }
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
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
    callerIdentity: gate.issueCallerIdentity(sender.id),
  };
  const { guard } = await loadMastraForTest();
  const owner = createMastraTurnOwner({
    open: true,
    backend,
    profile: gate,
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "synthetic" },
    appVersion: "0.0.0-test",
    loadRuntime: () => import("./mastra/agentRuntime.js"),
  });
  try {
    const completed = await owner.start(context, requests[0]!);
    if (completed.status !== "completed")
      throw new Error(JSON.stringify(completed));
    const interrupted = Promise.allSettled(
      requests.slice(1).map((request) => owner.start(context, request)),
    );
    await vi.waitFor(() => expect(executionIds.size).toBe(3));
    expect(owner.activeTurnCount()).toBe(2);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let mainClosed = false;
    const closing = owner.shutdown().then(() => {
      mainClosed = true;
    });
    await Promise.all([appendBlocked.promise, ambiguousStored.promise]);
    expect(await interrupted).toEqual(
      requests.slice(1).map(() => ({
        status: "rejected",
        reason: expect.objectContaining({
          message: "MASTRA_AGENT_TURN_ABORTED: quit",
        }),
      })),
    );
    // Release the two simulated sends so only the stalled audit append can hold Main at the deadline.
    heldResponse.resolve(reply);
    await vi.advanceTimersByTimeAsync(MASTRA_TURN_QUIT_BOUND_MS - 1);
    expect(owner.slotsInUse()).toBe(0);
    expect(mainClosed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(mainClosed).toBe(true);
    vi.useRealTimers();

    const { events } = JSON.parse(
      await native.aiAuditReadSnapshot(
        workspacePath,
        projectId,
        undefined,
        undefined,
        undefined,
      ),
    ) as { events: AiAuditEventInput[] };
    const rows = events.filter((row) => row.pathId === "chat_agent_main");
    expect(new Set(rows.map((row) => row.executionId))).toEqual(
      new Set(executionIds.values()),
    );
    const terminals = phases.map((phase) => {
      const events = rows.filter(
        (row) => row.executionId === executionIds.get(phase),
      );
      expect(
        events.filter((row) => row.eventType === "execution.started"),
      ).toHaveLength(1);
      expect(
        events.filter((row) => row.eventType === "request.dispatched"),
      ).toHaveLength(1);
      return events.filter((row) =>
        TERMINAL_AI_AUDIT_EVENT_TYPES.has(row.eventType),
      );
    });
    expect(
      terminals.map((events) => events.map((row) => row.eventType)),
    ).toEqual([["execution.succeeded"], ["execution.failed"], []]);
    expect(terminals[1]?.[0]?.payload).toMatchObject({
      remoteOutcome: "unknown",
      conservative: true,
      captureState: "partial",
      responseObserved: false,
      error: {
        message:
          "main agent turn ended without an observed provider outcome: quit",
      },
    });
    expect(
      JSON.parse(
        await native.aiAuditVerify(workspacePath, projectId, undefined),
      ),
    ).toMatchObject({ ok: true });
    expect(JSON.parse(await native.getWorkspaceLifecycleView())).toMatchObject({
      status: "ready",
    });
    expect(JSON.parse(await native.shutdownWorkspaceLifecycle())).toMatchObject(
      { status: "closed" },
    );
    expect(guard.external()).toEqual([]);
  } finally {
    heldResponse.resolve(reply);
    stalledAppend.resolve();
    vi.useRealTimers();
    guard.restore();
  }
}, 15_000);
