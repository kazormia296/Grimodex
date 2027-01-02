import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_START_COMMAND,
  MASTRA_AGENT_WRITE_TOOL_NAMES,
} from "../shared/mastraAgentTurnWire.js";
import {
  createMastraUiToolDefinitions,
  MASTRA_UI_TOOL_NAMES,
} from "../shared/mastraUiToolDefinitions.js";
import { createMastraWriteToolDefinitions } from "../shared/mastraWriteToolDefinitions.js";
import { deferred } from "../test-fixtures/deferred.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./mastra/napiMemoryBackend.js";

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { IPC, type Envelope } from "../shared/ipcContract.js";
import type { ProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import type { ProfileEgressGate } from "./profileEgress.js";

// 最初の試験は index.ts と依存先の読み込みを含み、負荷の高い機械では 30 秒を超える。
vi.setConfig({ testTimeout: 120_000 });

afterEach(() => {
  vi.doUnmock("@mastra/core/tools");
  vi.doUnmock("ai");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 記録が無効な起動では factory は呼ばれず、shutdown はローカルなオブジェクトの
// メソッド。記録を観測する試験だけ、宣言直後にその参照を渡す写しを使う。
async function importWithRecording() {
  const { default: ts } = await import("typescript");
  const text = await readFile(new URL("./index.ts", import.meta.url), "utf8");
  const source = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest);
  function declarationEnd(node: import("typescript").Node): number | undefined {
    if (
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        ({ name }) =>
          ts.isIdentifier(name) && name.text === "agentRunRecording",
      )
    )
      return node.end;
    return ts.forEachChild(node, declarationEnd);
  }
  const end = declarationEnd(source);
  if (!end) throw new Error("記録の参照を取得できません");
  const copy = fileURLToPath(
    new URL(`./${randomUUID()}.wiring.test.ts`, import.meta.url),
  );
  await writeFile(
    copy,
    `import { vi } from "vitest";\nexport const onRecording = vi.fn();\n${text.slice(0, end)}\nonRecording(agentRunRecording);\n${text.slice(end)}`,
    { flag: "wx" },
  );
  try {
    return (await import(/* @vite-ignore */ copy)) as {
      onRecording: Mock<(recording: ProductAgentRunRecording) => void>;
    };
  } finally {
    await unlink(copy);
  }
}

// rendererContainment.startupOrder と同じく、起動に伴う外部接触だけをスタブ化する。
function stubServices() {
  const noop = () => undefined;
  const service = () => ({
    start: noop,
    dispose: noop,
    disposeAll: noop,
    handlers: {},
  });
  vi.doMock("./linuxGraphics.js", () => ({ configureLinuxGraphics: noop }));
  vi.doMock("./userData.js", () => ({
    configureAppUserData: () => "fixture",
    defaultUserDataDirectoriesForApp: () => [],
  }));
  vi.doMock("./protocol.js", () => ({ registerAppProtocolScheme: noop }));
  vi.doMock("./devRendererUrl.js", () => ({
    shouldRegisterAppProtocol: () => false,
  }));
  vi.doMock("./imeShutdown.js", () => ({ registerImeShutdown: noop }));
  vi.doMock("./security.js", () => ({
    registerSecurityHandlers: noop,
    setExternalEgressGate: noop,
    applySessionPermissionPolicy: noop,
  }));
  vi.doMock("./downloadGuardElectron.js", () => ({
    installProductDownloadGuard: noop,
  }));
  vi.doMock("./shellCommands.js", () => ({
    resolveAppVersion: () => "test",
    buildShellCommandHandlers: () => ({}),
    registerShellBridgeHandlers: noop,
  }));
  vi.doMock("./credentialMigration.js", () => ({
    migrateLegacyKeyringToSafeStorage: () => ({ status: "skipped" }),
  }));
  vi.doMock("./keyStore.js", () => ({
    createKeyStore: () => ({ migrateOpenaiCompatibleKeys: noop }),
    readKeyStoreAiSettings: noop,
    guardAiSettingsSave: (backend: unknown) => backend,
    buildKeyStoreShellHandlers: () => ({}),
  }));
  vi.doMock("./modelCapabilityRuntime.js", () => ({
    resolveBundledSnapshotPath: noop,
    createModelCapabilityRuntime: ({ backend }: { backend: unknown }) => ({
      ...service(),
      backend,
    }),
  }));
  vi.doMock("./mcpSidecar.js", () => ({
    prepareMcpSidecarForStartup: noop,
    buildMcpConfigShellHandlers: () => ({}),
    scheduleMcpSidecarWarmup: noop,
  }));
  vi.doMock("./profileDataGuardDefault.js", () => ({
    getDefaultProfileDataGuard: noop,
  }));
  vi.doMock("./externalMount.js", () => ({
    createExternalMountManager: service,
  }));
  vi.doMock("./cliAi.js", () => ({ createCliAiManager: service }));
  vi.doMock("./codexAppServer/manager.js", () => ({
    createCodexAppServerManager: () => ({
      ...service(),
      handlersForOwner: noop,
      handleWorkspaceChanged: noop,
    }),
  }));
  vi.doMock("./vivliostyle.js", () => ({ createVivliostyleManager: service }));
  vi.doMock("./updater.js", () => ({
    resolveElectronUpdaterAvailability: () => ({ enabled: true }),
    createElectronUpdaterManager: service,
    cancelInstallOnStay: (guard: unknown) => guard,
  }));
  vi.doMock("./mozkeyInstaller.js", () => ({
    createMozkeyInstallerManager: service,
  }));
  vi.doMock("./licenseValidation.js", () => ({
    shouldStartLicenseValidation: () => false,
    createLicenseValidationScheduler: service,
  }));
  vi.doMock("./panelWorkspaceFollow.js", () => ({
    createPanelWorkspaceFollow: () => ({
      answerPanel: noop,
      beginMainSwitch: noop,
    }),
  }));
}

async function boot({
  unavailable = false,
  exposeRecording = false,
  memoryOwner,
}: {
  unavailable?: boolean;
  exposeRecording?: boolean;
  memoryOwner?: MemoryRuntimeOwner;
} = {}) {
  vi.resetModules();
  vi.stubEnv("GRIMODEX_APP_VERSION", "test");
  stubServices();
  const then = vi.fn<(ready: () => Promise<void>) => void>();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    setAsDefaultProtocolClient: () => true,
    requestSingleInstanceLock: () => true,
    getVersion: () => "test",
    whenReady: () => ({ then }),
  });
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
  });
  const win = Object.assign(new EventEmitter(), {
    id: 70,
    webContents: sender,
    isDestroyed: () => false,
  });
  type Invoke = (
    event: { sender: typeof sender },
    cmd: string,
    args: object,
  ) => Promise<Envelope>;
  const handle = vi.fn<(channel: string, handler: Invoke) => void>();
  vi.doMock("electron", () => ({
    app,
    safeStorage: {},
    ipcMain: { handle, on: vi.fn() },
    BrowserWindow: { getAllWindows: () => [], fromWebContents: () => win },
  }));
  vi.doMock("./windows.js", () => ({
    setWindowTitleLock: vi.fn(),
    setWindowCloseCancelledListener: vi.fn(),
    resetWindowTitles: vi.fn(),
    createMainWindow: () => win,
    panelWindowControl: {},
    openPanelWindow: vi.fn(),
    focusPanelWindow: vi.fn(),
    hasPanelWindow: vi.fn(),
  }));
  const backend = {
    onEvent:
      vi.fn<(listener: (channel: string, json: string) => void) => void>(),
    openWorkspace: vi.fn(async (path: string) => JSON.stringify({ path })),
    shutdownWorkspaceLifecycle: vi.fn(async () => undefined),
  };
  vi.doMock("./backend.js", () => ({
    initBackend: () => backend,
    getBackend: () => backend,
  }));
  const profile = {
    unavailable,
    restricted: false,
    activating: false,
    onStatusChange: vi.fn(),
    noteAppQuitting: vi.fn(),
    registerMainEgressParticipant:
      vi.fn<ProfileEgressGate["registerMainEgressParticipant"]>(),
    allowsBackendEvent: () => true,
    observeBackendEvent: vi.fn(),
    issueCallerIdentity: vi.fn((senderId: number) => ({ senderId })),
    assertInvoke: vi.fn(),
    assertPlaintextPublication: vi.fn(),
  };
  vi.doMock("./profileEgress.js", async (original) => ({
    ...(await original<typeof import("./profileEgress.js")>()),
    createProfileEgressGate: () => profile,
  }));
  const maintenance = {
    dispose: vi.fn(),
    handleBackendEvent: vi.fn(),
    quiesceForWorkspaceSwitch: vi.fn(),
  };
  vi.doMock("./narrativeMaintenanceBootstrap.js", () => ({
    bootstrapNarrativeMaintenance: () => ({
      scheduler: maintenance,
      coordinator: maintenance,
    }),
  }));
  vi.doMock("./narrativeFreshness.js", () => ({
    createNarrativeFreshnessScheduler: () => ({
      start: vi.fn(),
      dispose: vi.fn(),
      handleBackendEvent: vi.fn(),
      quiesceForWorkspaceSwitch: vi.fn(),
    }),
  }));
  const shutdown = await import("./narrativeMaintenanceShutdown.js");
  const finalize = vi.fn(async () => undefined);
  const finalizer = vi
    .spyOn(shutdown, "createNarrativeMaintenanceQuitFinalizer")
    .mockReturnValue(finalize);
  const gate = await import("./mastraAgentTurnGate.js");
  const parse = vi.spyOn(gate, "parseMastraAgentTurnCiSeam");
  const open = vi.spyOn(gate, "openMastraAgentTurnGate");
  const route = vi.spyOn(gate, "createMastraAgentTurnRoute");
  const ipc = await import("./ipc.js");
  const router = vi.spyOn(ipc, "registerIpcRouter");
  const approval = vi.spyOn(
    await import("./agentApprovalWiring.js"),
    "createAgentApprovalIpcWiring",
  );
  const loader = vi.spyOn(
    await import("./mastraAgentLoader.js"),
    "createMastraAgentLoader",
  );
  const tokenizer = vi.spyOn(
    await import("./mastraRead/o200kTokenizer.js"),
    "createMainO200kTokenizer",
  );
  const owners = await import("./mastraTurnOwner.js");
  const makeOwner = owners.createMastraTurnOwner;
  const create = vi
    .spyOn(owners, "createMastraTurnOwner")
    .mockImplementation((options) => {
      const owner = makeOwner(options);
      vi.spyOn(owner, "setSuccessfulWriteProcessor");
      return owner;
    });
  const runtime = await import("./mastra/memoryRuntimeOwner.js");
  const constructMemory = vi.spyOn(runtime, "MemoryRuntimeOwner");
  const wireMemory = vi.spyOn(
    await import("./mastraMemoryOwnerWiring.js"),
    "mastraMemoryOwnerWiring",
  );
  const onRecording =
    exposeRecording || memoryOwner
      ? (await importWithRecording()).onRecording
      : undefined;
  if (!onRecording) await import("./index.js");
  if (memoryOwner && onRecording) {
    // 定数は閉じたまま、記録の状態と配線の戻り値を識別できるようにする。
    open.mockReturnValue(true);
    onRecording.mockImplementation((recording) => {
      Object.assign(recording, { recordingState: "unavailable" });
    });
    wireMemory.mockReturnValue({ memoryOwner });
  }
  await then.mock.calls[0][0]();
  const handler = handle.mock.calls.find(
    ([channel]) => channel === IPC.invoke,
  )![1];
  const turnRoute = route.mock.results[0].value as ReturnType<
    typeof gate.createMastraAgentTurnRoute
  >;
  return {
    app,
    win,
    sender,
    backend,
    profile,
    maintenance,
    finalizer,
    finalize,
    gate,
    parse,
    open,
    route,
    turnRoute,
    router,
    ipc,
    loader,
    tokenizer,
    owners,
    create,
    approval,
    owner: create.mock.results[0].value as ReturnType<
      typeof owners.createMastraTurnOwner
    >,
    options: create.mock.calls[0][0],
    constructMemory,
    wireMemory,
    onRecording,
    recording: onRecording?.mock.calls[0][0],
    invoke: (cmd: string, args: object) => handler({ sender }, cmd, args),
  };
}

describe("index.ts の Mastra turn owner", () => {
  it("承認の切り出しは製品で開かず、組み立てからも指定しない", async () => {
    const h = await boot();
    expect(h.owners.DETACHED_APPROVAL_OPEN).toBe(false);
    expect(h.options.detachedApprovalOpen).toBeUndefined();
  });

  it("同じ起動情報と閉じた門を loader、owner、IPC で共有し、計画の道具を渡さない", async () => {
    const h = await boot();
    expect(h.gate.MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN).toBe(false);
    expect(h.owners.SESSION_PLAN_TOOLS_OPEN).toBe(false);
    expect(h.options.sessionPlanToolsOpen).toBeUndefined();
    expect(h.options.sessionPlanProposal).toBeUndefined();
    expect(h.parse).toHaveBeenCalledOnce();
    expect(h.open).toHaveBeenCalledExactlyOnceWith({
      seam: h.parse.mock.results[0].value,
      isPackaged: true,
    });
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.options.open).toBe(false);
    expect(h.loader).toHaveBeenCalledOnce();
    expect(h.loader.mock.calls[0][0].isOpen()).toBe(false);
    expect(h.router).toHaveBeenCalledOnce();
    const args = h.router.mock.calls[0];
    expect(args[12]).toBe(h.parse.mock.calls[0][0]);
    expect(args[13]).toBe(h.owner);
    expect(args[14]).toEqual({ enabled: false });
    expect(args[17]).toBe(h.approval.mock.results[0].value);
    expect(h.approval.mock.calls[0][0].runs).toBe(h.options.approval?.runs);
    expect(h.route.mock.calls[0][0].owner).toBe(h.owner);
    expect(h.route.mock.calls[0][0].open).toBe(false);
    expect(h.owner.setSuccessfulWriteProcessor).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
    );
    expect(h.options.tokenizer).toBe(h.tokenizer.mock.results[0].value);
    const load = vi.spyOn(h.loader.mock.results[0].value, "load");
    expect(load).not.toHaveBeenCalled();
    await expect(h.options.loadRuntime()).rejects.toMatchObject({
      code: "gate-closed",
    });
    expect(load).toHaveBeenCalledOnce();
    const bindings = await h.options.loadReadBindings!();
    expect(bindings.createTurnReadBindings).toBe(
      (await import("./mastraTurnReadBindings.js")).createTurnReadBindings,
    );
    await expect(
      h.invoke(MASTRA_AGENT_TURN_START_COMMAND, {}),
    ).resolves.toMatchObject({
      ok: true,
      value: { status: "refused", reason: "gate-closed" },
    });
    expect(h.profile.issueCallerIdentity).not.toHaveBeenCalled();
  });

  it("閉じた起動でもメモリを一度だけ配線し、入口では生成しない", async () => {
    const h = await boot();
    expect(h.wireMemory).toHaveBeenCalledExactlyOnceWith({
      enabled: false,
      open: false,
      backend: h.backend,
    });
    expect(h.wireMemory).toHaveBeenCalledBefore(h.create);
    expect(h.constructMemory).not.toHaveBeenCalled();
    expect(h.options).not.toHaveProperty("runRecording");
    expect(h.options).not.toHaveProperty("memoryOwner");
    expect(h.owner.withObservationClear).toBeUndefined();
  });

  it("回の記録の直後にメモリの配線結果を渡して同じ owner を組み立てる", async () => {
    const memoryOwner = new MemoryRuntimeOwner({} as NativeMemoryBackend);
    const h = await boot({ memoryOwner });
    expect(h.onRecording).toHaveBeenCalledOnce();
    expect(h.onRecording).toHaveBeenCalledBefore(h.wireMemory);
    expect(h.wireMemory).toHaveBeenCalledExactlyOnceWith({
      enabled: false,
      open: true,
      backend: h.backend,
    });
    expect(h.wireMemory.mock.calls[0][0].backend).toBe(h.backend);
    expect(h.wireMemory).toHaveBeenCalledBefore(h.create);
    expect(h.constructMemory).not.toHaveBeenCalled();
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.options.open).toBe(true);
    expect(h.options.runRecording).toBe(h.recording);
    expect(h.options.memoryOwner).toBe(memoryOwner);
    expect(Object.keys(h.options).slice(0, 3)).toEqual([
      "open",
      "runRecording",
      "memoryOwner",
    ]);
    expect(h.router.mock.calls[0][13]).toBe(h.owner);
    expect(memoryOwner.accepting).toBe(true);
    await h.owner.shutdown();
    expect(memoryOwner.accepting).toBe(false);
  });

  it("egress に一度登録し、停止の文脈と強制停止を owner に届ける", async () => {
    const { profile, owner } = await boot();
    const quiesce = vi.spyOn(owner, "quiesceForProfileEgress");
    const force = vi.spyOn(owner, "forceStopForProfileEgress");
    const calls = profile.registerMainEgressParticipant.mock.calls;
    expect(calls.map(([name]) => name)).toContain("cli-ai");
    const turns = calls.filter(([name]) => name === "mastra-turn-owner");
    expect(turns).toHaveLength(1);
    const [, stop, forceStop] = turns[0];
    const context = { abortNativeInFlight: vi.fn(() => true) };
    await stop(context);
    expect(quiesce).toHaveBeenCalledOnce();
    expect(quiesce.mock.calls[0][0]).toBe(context);
    forceStop!();
    expect(force).toHaveBeenCalledOnce();
  });

  it("egress が利用不能な起動では登録しない", async () => {
    const { profile } = await boot({ unavailable: true });
    expect(profile.registerMainEgressParticipant).not.toHaveBeenCalled();
  });

  it("backend の workspace 通知を profile と保守の観測後に同じ owner へ渡す", async () => {
    const { backend, profile, maintenance, owner } = await boot();
    const observe = vi.spyOn(owner, "handleBackendEvent");
    const payload = { path: "next" };
    expect(backend.onEvent).toHaveBeenCalledOnce();
    backend.onEvent.mock.calls[0][0](
      "workspace:opened",
      JSON.stringify(payload),
    );
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      "workspace:opened",
      payload,
    );
    expect(profile.observeBackendEvent).toHaveBeenCalledBefore(observe);
    expect(maintenance.handleBackendEvent).toHaveBeenCalledBefore(observe);
    expect(observe.mock.calls[0][1]).toBe(
      profile.observeBackendEvent.mock.calls[0][1],
    );
  });

  it.each(["owner", "window"])(
    "will-quit は %s の終了を待ち、記録、Native の順で閉じる。complete も owner を閉じる",
    async (pending) => {
      const {
        app,
        win,
        owner,
        recording,
        backend,
        finalizer,
        finalize,
        profile,
      } = await boot({ exposeRecording: true });
      const event = { preventDefault: vi.fn() };
      app.emit("will-quit", event);
      expect(profile.noteAppQuitting).toHaveBeenCalledBefore(finalize);
      expect(finalize).toHaveBeenCalledExactlyOnceWith(event);
      const [{ dispose, complete }] = finalizer.mock.calls[0];
      const turns = deferred<void>();
      const runs = deferred<void>();
      const shutdown = vi
        .spyOn(owner, "shutdown")
        .mockReturnValueOnce(turns.promise);
      const endRecording = vi
        .spyOn(recording!, "shutdown")
        .mockReturnValue(runs.promise);
      const native = backend.shutdownWorkspaceLifecycle;
      const done = dispose();
      try {
        if (pending === "owner") win.emit("closed");
        else turns.resolve();
        await setImmediate();
        expect(shutdown).toHaveBeenCalledOnce();
        expect(endRecording).not.toHaveBeenCalled();
        expect(native).not.toHaveBeenCalled();
        if (pending === "owner") turns.resolve();
        else win.emit("closed");
        await setImmediate();
        expect(endRecording).toHaveBeenCalledOnce();
        expect(native).not.toHaveBeenCalled();
      } finally {
        win.emit("closed");
        turns.resolve();
        runs.resolve();
        await done;
      }
      expect(native).toHaveBeenCalledOnce();
      await complete.mastraTurnOwner();
      expect(shutdown).toHaveBeenCalledTimes(2);
      expect(endRecording).toHaveBeenCalledOnce();
    },
  );
});

describe("IPC と owner の接続", () => {
  it("回答に送信元・窓・発行した識別子を渡し、承認情報を UI 回答として受け付けない", async () => {
    const { turnRoute, sender, win, profile, invoke, owner } = await boot();
    const handlersFor = vi.spyOn(turnRoute, "handlersFor");
    const answer = vi.spyOn(owner, "answer");
    const args = {
      requestId: "0f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a",
      refusal: "authority-revoked",
    };
    await expect(
      invoke(MASTRA_AGENT_TURN_ANSWER_COMMAND, args),
    ).resolves.toEqual({
      ok: true,
      value: { status: "refused", reason: "no-pending" },
    });
    expect(handlersFor).toHaveBeenCalledOnce();
    const [context] = handlersFor.mock.calls[0];
    expect(context.sender).toBe(sender);
    expect(context.win).toBe(win);
    expect(context.callerIdentity).toBe(
      profile.issueCallerIdentity.mock.results[0].value,
    );
    for (const key of [
      "approved",
      "resumeData",
      "requireApproval",
      "suspend",
    ]) {
      await expect(
        invoke(MASTRA_AGENT_TURN_ANSWER_COMMAND, { ...args, [key]: true }),
      ).resolves.toEqual({
        ok: true,
        value: { status: "refused", reason: "invalid" },
      });
    }
    expect(answer).not.toHaveBeenCalled();
  });

  it("adapter は SDK の再開・承認情報を UI の回答に流用しない", async () => {
    const createTool = vi.fn(
      (tool: { execute(args: unknown, context: unknown): Promise<unknown> }) =>
        tool,
    );
    vi.doMock("@mastra/core/tools", () => ({ createTool }));
    vi.doMock("ai", () => ({ jsonSchema: (schema: unknown) => schema }));
    const { createMastraAgentTools } =
      await import("./mastra/agentToolAdapter.js");
    const signal = new AbortController().signal;
    const execute = vi.fn(async () => ({
      text: "answer",
      tokensUsed: 1,
      summary: "ok",
    }));
    createMastraAgentTools({
      names: ["ask_user"],
      bindings: [{ name: "ask_user", description: "ask", execute }],
      tokenBudget: 100,
      countTokens: (text) => text.length,
      signal,
    });
    const args = { question: "test" };
    const agent = {
      toolCallId: "one",
      approved: true,
      resumeData: "other",
      suspend: vi.fn(),
    };
    const [tool] = createTool.mock.calls[0];
    await expect(tool.execute(args, { agent })).resolves.toBe("answer");
    expect(execute).toHaveBeenCalledExactlyOnceWith(args, {
      toolCallId: "one",
      signal,
    });
    expect(agent.suspend).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "切替時は保守・Native より先に owner を止め、結果 %s で再開する",
    async (ok) => {
      const { owner, maintenance, backend, invoke } = await boot();
      const resume = vi.fn(async () => undefined);
      const acquire = vi
        .spyOn(owner, "quiesceForWorkspaceSwitch")
        .mockResolvedValue({ resume });
      if (!ok)
        backend.openWorkspace.mockRejectedValueOnce(new Error("open failed"));
      expect(await invoke("open_workspace", { path: "next" })).toMatchObject({
        ok,
      });
      expect(acquire).toHaveBeenCalledBefore(
        maintenance.quiesceForWorkspaceSwitch,
      );
      expect(maintenance.quiesceForWorkspaceSwitch).toHaveBeenCalledBefore(
        backend.openWorkspace,
      );
      expect(backend.openWorkspace).toHaveBeenCalledBefore(resume);
      expect(resume).toHaveBeenCalledExactlyOnceWith(ok);
    },
  );

  it("共有の UI 定義と書込み定義に対応する Main の発行・束縛口を渡す", async () => {
    const { options, ipc } = await boot();
    const args = { chatMessageId: "chat" } as AgentWireArgs;
    const response = { blocks: [], stopReason: "end_turn" };
    const issue = vi
      .spyOn(ipc, "issueAgentAuthorityCapabilitiesForSender")
      .mockResolvedValue(response);
    const identity = { senderId: 7 };
    const defer = vi.fn();
    await options.issueWriteCapabilities!(
      7,
      args,
      response,
      options.backend!,
      identity,
      defer,
    );
    expect(issue).toHaveBeenCalledExactlyOnceWith(
      7,
      args,
      response,
      options.backend,
      identity,
      defer,
      { issuer: "mastra" },
    );
    expect(options.bindWriteCapability).toBe(
      ipc.consumeAndBindAgentAuthorityCapability,
    );
    expect(
      createMastraUiToolDefinitions()
        .map(({ name }) => name)
        .sort(),
    ).toEqual([...MASTRA_UI_TOOL_NAMES].sort());
    expect(createMastraWriteToolDefinitions().map(({ name }) => name)).toEqual(
      MASTRA_AGENT_WRITE_TOOL_NAMES,
    );
    expect(
      MASTRA_AGENT_WRITE_TOOL_NAMES.map(
        (name) => ipc.AGENT_TOOL_COMMANDS[name].command,
      ),
    ).toEqual([
      "agent_codex_create",
      "agent_codex_update",
      "agent_foreshadow_create",
      "agent_foreshadow_update",
      "agent_snippet_create",
      "ai_tree_plan_apply",
      "agent_propose_scene_body",
      "agent_event_create",
      "agent_event_update",
      "agent_event_delete",
      "agent_scene_event_link",
      "agent_scene_event_unlink",
      "agent_event_set_participants",
      "agent_event_relation_add",
      "agent_event_relation_remove",
    ]);
  });
});
