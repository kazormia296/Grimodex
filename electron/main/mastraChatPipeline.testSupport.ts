import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import type { CommandArgs, NapiBackendLike } from "../shared/ipcContract.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";

// Electron の窓とプロセス間の配送だけを同じプロセスに置き換える。
const bridge = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const target = (id: number) => ({
    id,
    isDestroyed: () => false,
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
  });
  const sender = {
    ...target(7),
    send: (channel: string, ...args: unknown[]) =>
      listeners.get(channel)?.({}, ...args),
  };
  return {
    handlers,
    listeners,
    sender,
    win: { ...target(70), webContents: sender },
    userData: "",
  };
});

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => bridge.userData,
    getGPUFeatureStatus: () => ({}),
    isPackaged: false,
  },
  dialog: {},
  shell: {},
  BrowserWindow: {
    fromWebContents: () => bridge.win,
    getAllWindows: () => [bridge.win],
  },
  ipcMain: { handle: bridge.handlers.set.bind(bridge.handlers), on: vi.fn() },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      const handler = bridge.handlers.get(channel);
      if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
      return handler({ sender: bridge.sender }, ...args);
    },
    on: bridge.listeners.set.bind(bridge.listeners),
    send: vi.fn(),
  },
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) =>
      vi.stubGlobal(name, value),
  },
}));
vi.mock("./windows.js", () => ({
  getWindow: (name: string) => (name === "main" ? bridge.win : undefined),
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

export async function chatPipeline() {
  // 復元後の画面や有効化済みの制限を次の試験へ引き継がない。
  vi.resetModules();
  bridge.handlers.clear();
  bridge.listeners.clear();
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-mastra-chat-")),
  );
  bridge.userData = path.join(root, "app-data");
  mkdirSync(bridge.userData);
  const { Backend } = createRequire(import.meta.url)(
    path.resolve(__dirname, "../native/grimodex-node/grimodex-node.node"),
  ) as { Backend: new (appData: string) => Backend };
  const native = new Backend(bridge.userData);
  const { loadMastraForTest } =
    await import("./mastra/agentModel.testSupport.js");
  const { guard } = await loadMastraForTest();
  onTestFinished(async () => {
    try {
      expect(
        JSON.parse(await native.shutdownWorkspaceLifecycle()),
      ).toMatchObject({ status: "closed" });
      expect(guard.external()).toEqual([]);
    } finally {
      guard.restore();
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const send = vi.fn<(args: AgentWireArgs) => Promise<string>>();
  const remove = vi.fn(native.agentEventDelete.bind(native));
  const decide = vi.fn(native.agentRunDecideDetachedApproval!.bind(native));
  const settings = { provider: "anthropic", model: "claude-sonnet-4-5" };
  const backend = new Proxy(native, {
    get(target, key) {
      if (key === "getAiSettings") return async () => JSON.stringify(settings);
      if (key === "sendAgentMessage") return send;
      if (key === "agentEventDelete") return remove;
      if (key === "agentRunDecideDetachedApproval") return decide;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus, sendMainEventToWindow } =
    await import("./events.js");
  const ipc = await import("./ipc.js");
  const { createMastraTurnOwner } = await import("./mastraTurnOwner.js");
  const { createAgentApprovalRuns } = await import("./agentApprovalRuns.js");
  const { createAgentApprovalWaits } = await import("./agentApprovalWaits.js");
  const { createAgentApprovalChangedHandler, createAgentApprovalIpcWiring } =
    await import("./agentApprovalWiring.js");
  const { createProductAgentRunRecording } =
    await import("./agentRunRecordingFactory.js");
  const { createPerCodePointTokenizer } =
    await import("../shared/mastraRead/tokenizer.testSupport.js");
  const profile = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, profile);
  const waits = createAgentApprovalWaits();
  const runs = createAgentApprovalRuns({
    onChanged: (change) => changed(change),
  });
  const changed = createAgentApprovalChangedHandler({
    runs,
    waits,
    send: sendMainEventToWindow,
  });
  const runRecording = createProductAgentRunRecording({
    backend,
    profile,
    approvalRuns: runs,
  });
  const loopEnd = vi.fn();
  const owner = createMastraTurnOwner({
    open: true,
    sessionPlanToolsOpen: true,
    detachedApprovalOpen: true,
    runRecording,
    approval: { runs, waits, recorder: runRecording.approvalRecorder },
    backend,
    profile,
    appVersion: "0.0.0-test",
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "dummy" },
    loadRuntime: async () => {
      const runtime = await import("./mastra/agentRuntime.js");
      return {
        createMastraAgentRuntime: () => ({
          async runTurn(input) {
            const result = await runtime
              .createMastraAgentRuntime()
              .runTurn(input);
            loopEnd();
            return result;
          },
        }),
      };
    },
    loadReadBindings: () => import("./mastraTurnReadBindings.js"),
    issueWriteCapabilities: (sender, args, reply, writer, identity, defer) =>
      ipc.issueAgentAuthorityCapabilitiesForSender(
        sender,
        args as unknown as CommandArgs,
        reply,
        writer,
        identity as MainIssuedCallerIdentity,
        defer,
        { issuer: "mastra" },
      ),
    agentAuthorityRequestId: ipc.agentAuthorityRequestId,
    bindWriteCapability: ipc.consumeAndBindAgentAuthorityCapability,
  });
  onTestFinished(async () => {
    await owner.shutdown();
    await runRecording.shutdown();
  });
  const start = vi.spyOn(owner, "start");
  profile.registerMainEgressParticipant(
    "mastra-turn-owner",
    (context) => owner.quiesceForProfileEgress(context),
    () => owner.forceStopForProfileEgress(),
  );
  ipc.registerIpcRouter(
    backend,
    {},
    { resolveApiKeyForRequest: () => "dummy", getApiKeyForRequest: () => null },
    undefined,
    undefined,
    profile,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    owner,
    runRecording.legacyRunRecording,
    undefined,
    undefined,
    createAgentApprovalIpcWiring({ runs, waits }),
  );
  await import("../preload/index.js");
  return {
    root,
    backend,
    profile,
    settings,
    send,
    remove,
    decide,
    waits,
    owner,
    start,
    loopEnd,
  };
}
