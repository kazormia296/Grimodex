import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { IPC, type Envelope } from "../shared/ipcContract.js";
import type { ProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import type { ProfileEgressGate } from "./profileEgress.js";

// 記録が無効な起動では factory は呼ばれず、shutdown はローカルなオブジェクトの
// メソッド。終了試験だけ、宣言直後にその参照を公開する写しを使う。呼出し側は変更しない。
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
    new URL(`./${randomUUID()}.testSupport.ts`, import.meta.url),
  );
  await writeFile(
    copy,
    `export let recordingForTest;\n${text.slice(0, end)}\nrecordingForTest = agentRunRecording;\n${text.slice(end)}`,
    { flag: "wx" },
  );
  try {
    return (await import(/* @vite-ignore */ copy)) as {
      recordingForTest: ProductAgentRunRecording;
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

export async function boot({
  unavailable = false,
  exposeRecording = false,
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
  const recordingModule = exposeRecording
    ? await importWithRecording()
    : undefined;
  if (!exposeRecording) await import("./index.js");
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
    recording: recordingModule?.recordingForTest,
    invoke: (cmd: string, args: object) => handler({ sender }, cmd, args),
  };
}
