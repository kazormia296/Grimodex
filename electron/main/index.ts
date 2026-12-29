/**
 * Electron main プロセスのエントリポイント。
 *
 * - app ライフサイクル管理 + 単一インスタンスロック（S3）
 * - napi Backend ロード → invoke ルーター → イベントバスの接続（S4）
 * - 本番ロード: app:// スキーム登録 + dist/ 配信（S8）
 *   （設計書 docs/Grimodex_Electron移行Phase2設計書.md §2 / §8 S4 / S8）
 */
import path from "node:path";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { BrowserWindow, app, dialog, safeStorage, webContents } from "electron";

import { setAsideBrokenAiSettings } from "./aiSettingsBroken.js";
import {
  getBackend,
  getBackendConstructionFailure,
  initBackend,
} from "./backend.js";
import { createCliAiManager } from "./cliAi.js";
import { isolatedCodexHome } from "./codexAppServer/isolatedHome.js";
import { createCodexAppServerManager } from "./codexAppServer/manager.js";
import { readPersistedCodexAppServerSettings } from "./codexAppServer/persistedSettings.js";
import { createRuntimeThreadBindingStore } from "./codexAppServer/threadBindingStore.js";
import { migrateLegacyKeyringToSafeStorage } from "./credentialMigration.js";
import {
  broadcastBackendEvent,
  broadcastMainEvent,
  registerEventBus,
  refreshWorkspaceLifecycleView,
  sendAiStreamTerminalToWindow,
  setBackendEventEgressGate,
  sendBackendEventToWindow,
  sendMainEventToWindow,
} from "./events.js";
import { shouldRegisterAppProtocol } from "./devRendererUrl.js";
import { installProductDownloadGuard } from "./downloadGuardElectron.js";
import { createExternalMountManager } from "./externalMount.js";
import { registerImeShutdown } from "./imeShutdown.js";
import {
  parseBodyDeclarationCiSeam,
  startBodyDeclarationCiSeam,
} from "./bodyDeclarationCiSeam.js";
import {
  agentAuthorityRequestId,
  agentAuthorityStagingIdFor,
  consumeAndBindAgentAuthorityCapability,
  issueAgentAuthorityCapabilitiesForSender,
  nir1LocalGenerationLaunchFromApp,
  registerIpcRouter,
} from "./ipc.js";
import {
  linkSessionPlanProposal,
  settleSessionPlanProposal,
} from "./sessionWork/sessionPlanProposal.js";
import type { CommandArgs, LegacyRunRecording } from "./ipc.js";
import { createMastraAgentLoader } from "./mastraAgentLoader.js";
import { mastraMemoryOwnerWiring } from "./mastraMemoryOwnerWiring.js";
import {
  createMainO200kTokenizer,
  resolveMainTokenizerAssetPaths,
} from "./mastraRead/o200kTokenizer.js";
import {
  openMastraAgentTurnGate,
  parseMastraAgentTurnCiSeam,
} from "./mastraAgentTurnGate.js";
import {
  createMastraTurnOwner,
  SESSION_PLAN_TOOLS_OPEN,
} from "./mastraTurnOwner.js";
import {
  createMainGrantController,
  createMainGrantInFlight,
} from "./mainGrant.js";
import { createAiStreamTerminalTracker } from "./aiStreamTerminals.js";
import { observeMainBackendEvent } from "./roundTripStreamTap.js";
import {
  createProfileActivationController,
  createProfileEgressStatusNotifier,
} from "./profileActivation.js";
import {
  parseProfileActivationCiSeam,
  startProfileActivationCiSeam,
} from "./profileActivationCiSeam.js";
import {
  buildKeyStoreShellHandlers,
  createKeyStore,
  guardAiSettingsSave,
  readKeyStoreAiSettings,
} from "./keyStore.js";
import {
  createLicenseValidationScheduler,
  shouldStartLicenseValidation,
} from "./licenseValidation.js";
import {
  createModelCapabilityRuntime,
  resolveBundledSnapshotPath,
} from "./modelCapabilityRuntime.js";
import { createNarrativeFreshnessScheduler } from "./narrativeFreshness.js";
import { bootstrapNarrativeMaintenance } from "./narrativeMaintenanceBootstrap.js";
import {
  createNarrativeMaintenanceQuitFinalizer,
  waitForAllWindowsClosed,
} from "./narrativeMaintenanceShutdown.js";
import {
  createUnsavedEditsGuard,
  showUnsavedFatalExitDialog,
} from "./unsavedEditsGuard.js";
import type { NarrativeMaintenanceTriggerCoordinator } from "./narrativeMaintenanceTriggers.js";
import { configureLinuxGraphics } from "./linuxGraphics.js";
import { createMozkeyInstallerManager } from "./mozkeyInstaller.js";
import {
  buildMcpConfigShellHandlers,
  prepareMcpSidecarForStartup,
  resolveMcpSidecarPath,
  scheduleMcpSidecarWarmup,
} from "./mcpSidecar.js";
import {
  registerAppProtocolHandler,
  registerAppProtocolScheme,
} from "./protocol.js";
import { getDefaultProfileDataGuard } from "./profileDataGuardDefault.js";
import { createRendererContainment } from "./rendererContainmentStartup.js";
import { showSavePathDialog } from "./shellCommands.js";
import {
  configureAppUserData,
  defaultUserDataDirectoriesForApp,
} from "./userData.js";
import {
  cancelInstallOnStay,
  createElectronUpdaterManager,
  resolveElectronUpdaterAvailability,
} from "./updater.js";
import { createVivliostyleManager } from "./vivliostyle.js";
import {
  createMainWindow,
  getWindow,
  panelWindowControl,
  resetWindowTitles,
  setWindowCloseCancelledListener,
  setWindowTitleLock,
} from "./windows.js";
import {
  createAgentApprovalRuns,
  type AgentApprovalRunsChange,
} from "./agentApprovalRuns.js";
import { createLegacyAgentApprovalHold } from "./agentApprovalLegacyHold.js";
import { createAgentApprovalResume } from "./agentApprovalResume.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import {
  createProductAgentRunRecording,
  type ProductAgentRunRecording,
} from "./agentRunRecordingFactory.js";
import { createPanelWorkspaceFollow } from "./panelWorkspaceFollow.js";
import { parseWorkspaceLifecycleView } from "./workspaceLifecycleView.js";
import { createProfileEgressGate } from "./profileEgress.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";
import {
  applySessionPermissionPolicy,
  registerSecurityHandlers,
  setExternalEgressGate,
} from "./security.js";
import { parseWebEditorHandoffProtocolRequest } from "./webEditorHandoffProtocol.js";
import {
  shouldUseProductJourneyAi,
  wrapBackendForProductJourneyAi,
} from "./productJourneyAi.js";
import {
  configureNarrativeMaintenanceCiSeam,
  createNarrativeMaintenanceCiHeldFreshnessWriter,
  shouldFailFastNarrativeMaintenanceCiLaunch,
  shouldDisableNarrativeFreshnessForLaunch,
  writeNarrativeMaintenanceCiReceipt,
  type NarrativeMaintenanceCiBackend,
  type NarrativeMaintenanceCiHeldFreshnessWriter,
} from "./narrativeMaintenanceCiSeam.js";

const WEB_EDITOR_HANDOFF_EVENT = "web-editor-handoff:requested";
const WEB_EDITOR_HANDOFF_PAYLOAD = {
  kind: "web-editor-handoff",
} as const;

// A deep link is only an instruction to display the desktop handoff importer.
// It deliberately carries neither a path nor manuscript data. Startup links can
// arrive before BrowserWindow exists (including macOS open-url), so retain one
// pending request until the main renderer has completed its first load.
let pendingWebEditorHandoff =
  parseWebEditorHandoffProtocolRequest(process.argv) !== null;
let mainRendererReady = false;

async function initializeNarrativeMaintenanceStartup(
  userDataDir: string,
): Promise<{
  initializedBackend: ReturnType<typeof initBackend>;
  profileEgress: Awaited<ReturnType<typeof createProfileEgressGate>>;
  narrativeMaintenanceCiSeam: Awaited<
    ReturnType<typeof configureNarrativeMaintenanceCiSeam>
  >;
  narrativeMaintenanceCiHeldFreshnessWriter: NarrativeMaintenanceCiHeldFreshnessWriter | null;
} | null> {
  const failFast = shouldFailFastNarrativeMaintenanceCiLaunch({
    isPackaged: app.isPackaged,
    env: process.env,
  });
  try {
    // Ordinary/packaged launches retain the backend's explicit fail-soft
    // envelope. The owner-gated CI acceptance launch must fail before a
    // renderer can appear when native startup is unavailable.
    const initializedBackend = initBackend({ failFast });
    // D2a is the first main/native boundary after backend construction. It
    // must complete before CI seams, workspace events, schedulers, or a
    // renderer can publish profile plaintext.
    // R-7: an unreadable profile state file stops the Backend's construction;
    // the gate keeps that closed reason (not the message) for the renderer.
    const profileEgress = await createProfileEgressGate(initializedBackend, {
      backendConstructionFailure: initializedBackend
        ? null
        : getBackendConstructionFailure(),
    });
    setBackendEventEgressGate(profileEgress);
    // The product-journey seam is deliberately configured at this one startup
    // point: after native initialization, before any scheduler can observe a
    // workspace event. Unauthorized launches return inactive without reading
    // or forwarding the test-only environment values.
    const narrativeMaintenanceCiSeam =
      await configureNarrativeMaintenanceCiSeam(
        initializedBackend as unknown as NarrativeMaintenanceCiBackend | null,
        {
          isPackaged: app.isPackaged,
          env: process.env,
        },
      );
    // The harness may accept a seam-controlled renderer only after native
    // configuration has acknowledged the exact launch. Production launches
    // are inactive and therefore intentionally write no receipt.
    await writeNarrativeMaintenanceCiReceipt(narrativeMaintenanceCiSeam, {
      isPackaged: app.isPackaged,
      userDataDir,
    });
    const narrativeMaintenanceCiHeldFreshnessWriter =
      createNarrativeMaintenanceCiHeldFreshnessWriter(
        narrativeMaintenanceCiSeam,
        {
          userDataDir,
        },
      );
    return {
      initializedBackend,
      profileEgress,
      narrativeMaintenanceCiSeam,
      narrativeMaintenanceCiHeldFreshnessWriter,
    };
  } catch (error) {
    if (!failFast) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `[grimodex-electron] CI product-journey startup failed: ${detail}`,
    );
    app.exit(1);
    return null;
  }
}

function flushPendingWebEditorHandoff(): void {
  if (!pendingWebEditorHandoff || !mainRendererReady) return;
  const main = getWindow("main");
  if (!main || main.isDestroyed()) return;
  pendingWebEditorHandoff = false;
  sendMainEventToWindow(
    main.webContents.id,
    WEB_EDITOR_HANDOFF_EVENT,
    WEB_EDITOR_HANDOFF_PAYLOAD,
  );
}

function acceptWebEditorHandoffProtocolRequest(
  argvOrUrl: string | readonly string[],
): boolean {
  if (!parseWebEditorHandoffProtocolRequest(argvOrUrl)) return false;
  pendingWebEditorHandoff = true;
  flushPendingWebEditorHandoff();
  return true;
}

// Chromium の GPU process 初期化より前に Linux 固有の graphics policy を確定する。
configureLinuxGraphics(app);

// Phase 4: packaged版は既存Tauriのdata_dirをそのまま正本にし、dev版は
// GrimodexElectronDevへ隔離する。スモークの絶対overrideもここで処理する。
// 単一instance lock / native backend / window-state / credential / MCPが同じpathを
// 観測するよう、readyとrequestSingleInstanceLockより前に作成まで完了させる。
const configuredUserDataDir = configureAppUserData(app);

// app:// の standard スキーム特権は ready 前に 1 回だけ登録できる（§8 S8）。
// dev（ELECTRON_RENDERER_URL あり）でも登録自体は無害 — ハンドラは本番のみ。
registerAppProtocolScheme();

// NC-1（K3/3）: renderer の外向き通信を Main の network 層で塞ぐ。`app://bundle` を
// 読む起動（packaged は常に。dev server を読む非 packaged の起動だけ除く）にだけ適用し、
// 除くときは policy の handler も登録しない。`host-resolver-rules` は ready の前にしか
// 当てられない。
const rendererContainment = shouldRegisterAppProtocol()
  ? createRendererContainment()
  : null;
rendererContainment?.appendResolverSwitch();

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // electron-builder writes the packaged OS metadata; this runtime registration
  // also repairs the association when an installed package is launched directly.
  if (app.isPackaged && !app.setAsDefaultProtocolClient("grimodex")) {
    console.warn(
      "[grimodex-electron] failed to register the grimodex protocol handler",
    );
  }

  registerImeShutdown(app, getBackend);

  app.on("second-instance", (_event, argv) => {
    acceptWebEditorHandoffProtocolRequest(argv);
    const main = getWindow("main");
    if (!main) return;
    if (main.isMinimized()) main.restore();
    main.focus();
  });

  app.on("open-url", (event, url) => {
    if (acceptWebEditorHandoffProtocolRequest(url)) {
      event.preventDefault();
    }
  });

  registerSecurityHandlers(app);
  // NC-1: 最初の webContents が作られる前に、全 webContents への policy の handler を登録する。
  rendererContainment?.registerWebContentsPolicy();

  void app.whenReady().then(async () => {
    performance.mark("grimodex:electron-when-ready");
    // NC-1: default session の最初の接触。listener → setProxy → closeAllConnections →
    // 自己確認を 5 秒の共有の期限で包み、(A)(B) の接触と initBackend と最初の窓より前に
    // 完了させる。失敗は固定コードを stderr に出して app.quit() し、窓を作らない。
    if (rendererContainment && !(await rendererContainment.start())) return;
    // Migration / audit metadata must see the desktop app version, not the
    // grimodex-db crate version. Prefer an explicit override when present.
    const { resolveAppVersion } = await import("./shellCommands.js");
    process.env.GRIMODEX_APP_VERSION ??= resolveAppVersion();
    applySessionPermissionPolicy();
    // SF-1: Chromium の download の保存先を、書く前に検査する。
    installProductDownloadGuard();
    // 本番ロード（§8 S8）: vite build 成果物 dist/ を app://bundle/ で配信。
    // main.cjs は <repo>/dist-electron/ に出るため dist は 1 つ上の隣。
    if (shouldRegisterAppProtocol()) {
      registerAppProtocolHandler(path.join(__dirname, "..", "dist"));
    }
    const startup = await initializeNarrativeMaintenanceStartup(
      configuredUserDataDir,
    );
    if (!startup) return;
    const {
      initializedBackend,
      profileEgress,
      narrativeMaintenanceCiSeam,
      narrativeMaintenanceCiHeldFreshnessWriter,
    } = startup;
    setExternalEgressGate(() => profileEgress.assertExternalUrl());
    // restricted（unavailable を含む）の間は、renderer の document.title を窓の
    // title に反映しない。
    setWindowTitleLock(
      () => profileEgress.restricted || profileEgress.unavailable,
    );
    // モデル能力の registry の写し（PR-C2）。「モデル情報の自動更新」を AiSettings の往復に載せるため、
    // backend をここで包む（以降の `backend` はこの包んだもの）。取得 scheduler と読み取り専用の IPC もここ。
    const modelCapability = createModelCapabilityRuntime({
      // 取得は packaged のときだけ（updater と同じ app.isPackaged の gating）。
      isPackaged: app.isPackaged,
      userDataDir: configuredUserDataDir,
      bundledPath: resolveBundledSnapshotPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        mainDir: __dirname,
      }),
      backend: wrapBackendForProductJourneyAi(
        initializedBackend,
        shouldUseProductJourneyAi({ isPackaged: app.isPackaged }),
      ),
      profile: profileEgress,
    });
    // Phase 4: final Tauri releaseのOS keyringかsafeStorageへ、1回だけ
    // copyする。旧keyringはrollback用に残し、plaintextはmainから出さない。
    // 全キーの暗号化・復号検証が成功するまでmarker/暗号文を確定しない。
    const keyStore = createKeyStore(configuredUserDataDir, safeStorage);
    try {
      const migration = await migrateLegacyKeyringToSafeStorage(
        modelCapability.backend,
        keyStore,
        configuredUserDataDir,
      );
      if (migration.status === "migrated") {
        console.log(
          `[grimodex-electron] legacy keyring migration complete: imported=${migration.imported} skipped=${migration.skippedExisting}`,
        );
      } else if (migration.status === "unavailable" && app.isPackaged) {
        throw new Error(
          "The packaged native backend does not include legacy-keyring-migration",
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(
        `[grimodex-electron] legacy keyring migration failed: ${detail}`,
      );
      await dialog.showMessageBox({
        type: "warning",
        title: "APIキーの移行を完了できませんでした",
        message:
          "旧版のAPIキーは削除されていません。必要な場合は設定画面で再入力してください。",
        detail,
        buttons: ["OK"],
        defaultId: 0,
        noLink: true,
      });
    }
    const readAiSettings = readKeyStoreAiSettings(modelCapability.backend);
    const migrateKeyOrigins = () =>
      keyStore.migrateOpenaiCompatibleKeys(readAiSettings);
    try {
      await migrateKeyOrigins();
    } catch (error) {
      console.error(
        "[grimodex-electron] API key origin migration failed",
        error,
      );
    }
    const backend = guardAiSettingsSave(
      modelCapability.backend,
      migrateKeyOrigins,
      () => setAsideBrokenAiSettings(configuredUserDataDir),
    );
    // Packaged Linux copies the MCP binary out of a transient AppImage mount.
    // Resolution is lazy and singleflight so it cannot delay first window paint.
    const resolveMcpSidecar = prepareMcpSidecarForStartup(app.isPackaged, () =>
      resolveMcpSidecarPath(),
    );
    const mcpConfigHandlers = buildMcpConfigShellHandlers(
      backend,
      path.join(configuredUserDataDir, "license.json"),
      resolveMcpSidecar,
      path.join(configuredUserDataDir, "profile-egress.json"),
    );
    // external_mount（§2 バッチ2）: registry + chokidar watcher を持つ常駐
    // マネージャを 1 個生成し、その shell コマンドハンドラを invoke ルーターへ
    // 注入する。watcher イベントは backend event として全窓へ配信（external-mount://
    // の全窓 broadcast 契約）。
    const externalMount = createExternalMountManager(broadcastBackendEvent, {
      // SF-1: profile data directory に重なる root と対象を拒否する。
      profileDataGuard: getDefaultProfileDataGuard(),
      // E-3: restricted（unavailable を含む）の間は read／write／mtime を .md に限る。
      isProfileRestricted: () =>
        profileEgress.restricted || profileEgress.unavailable,
    });
    // CLI AI（バッチ3c）: active child / abort / process-tree kill を invoke を跨いで
    // 共有する単一 manager。イベントは固定 cli:stream-* を全窓へ配信する。
    const cliAi = createCliAiManager(broadcastBackendEvent, {
      chatLaunchBaseDir: configuredUserDataDir,
      // 自動検出外のpathはrendererの文字列だけでは信頼しない。ユーザーがpathを
      // 見た上でnative dialogを明示許可した場合だけ、session allowlistへ入れる。
      authorizeExecutable: async (kind, executable, identity) => {
        const { response } = await dialog.showMessageBox({
          type: "warning",
          title: "CLI実行の確認",
          message: `${kind} CLIを実行しますか？`,
          detail: [
            "Grimodexが次のcanonical実行ファイルを起動し、プロンプトをstdinで渡します。",
            "自分で設定した信頼できるCLIであることを確認してください。",
            "",
            executable,
            `SHA-256: ${identity.sha256}`,
          ].join("\n"),
          buttons: ["許可", "キャンセル"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        return response === 0;
      },
    });
    // Codex App Serverはlazy起動。rendererには高水準commandだけを公開し、
    // workspace path / thread binding / read-only policyはmain側で確定する。
    const codexApp = createCodexAppServerManager({
      broadcast: broadcastBackendEvent,
      sendToOwner: sendBackendEventToWindow,
      getWorkspacePath: backend?.getActiveWorkspacePath
        ? () => backend.getActiveWorkspacePath!()
        : undefined,
      threadBindings: createRuntimeThreadBindingStore(backend),
      appVersion: app.getVersion(),
      chatLaunchBaseDir: configuredUserDataDir,
      codexHomeDir: isolatedCodexHome(configuredUserDataDir),
      getConfiguredExecutable: async () =>
        (await readPersistedCodexAppServerSettings(backend)).binaryPath,
      authorizeExecutable: async ({ executable, sha256 }) => {
        const { response } = await dialog.showMessageBox({
          type: "warning",
          title: "Codex App Server実行の確認",
          message: "Codex App Serverを実行しますか？",
          detail: [
            "Grimodexが次のcanonical実行ファイルを常駐起動します。",
            "自分でインストールした信頼できるCodex CLIであることを確認してください。",
            "",
            executable,
            `SHA-256: ${sha256 ?? "取得できませんでした"}`,
          ].join("\n"),
          buttons: ["許可", "キャンセル"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        return response === 0;
      },
      getAllowApprovals: async () =>
        (await readPersistedCodexAppServerSettings(backend)).allowApprovals,
      getReadOnlyMcpServer: async (projectId, expectedWorkspacePath) => {
        const info = await mcpConfigHandlers.get_mcp_config({});
        if (typeof info !== "object" || info === null || Array.isArray(info)) {
          throw new Error("MCP config response is invalid");
        }
        const record = info as Record<string, unknown>;
        const command = record.command;
        const workspace = record.workspace;
        const argsPrefix = record.argsPrefix;
        if (
          typeof command !== "string" ||
          typeof workspace !== "string" ||
          !path.isAbsolute(command) ||
          !path.isAbsolute(workspace)
        ) {
          throw new Error("MCP config contains non-absolute paths");
        }
        if (realpathSync.native(workspace) !== expectedWorkspacePath) {
          throw new Error("MCP config does not match the active workspace");
        }
        const prefix = Array.isArray(argsPrefix)
          ? argsPrefix.filter(
              (value): value is string => typeof value === "string",
            )
          : [];
        return {
          command,
          args: [
            ...prefix,
            "--workspace",
            expectedWorkspacePath,
            "--project",
            projectId,
            "--readonly",
          ],
          env: {},
        };
      },
      appendAuditObservations: async (auditContext, observations) => {
        if (!backend?.aiAuditAppendBatch) {
          throw new Error("Native AI audit backend is unavailable");
        }
        const appVersion = app.getVersion();
        const events = observations.map((observation) => ({
          eventId: randomUUID(),
          executionId: auditContext.executionId,
          operationId: auditContext.operationId,
          parentExecutionId: auditContext.parentExecutionId,
          pathId: auditContext.pathId,
          eventType: "request.prepared",
          timestamp: Date.now(),
          payload: {
            captureState: observation.captureState,
            credentialsExcluded: true,
            effectiveRequestReceipt: true,
            request: {
              provider: observation.provider,
              ...(observation.model === null
                ? {}
                : { model: observation.model }),
              messages: observation.modelVisibleMessages,
              options: {
                runtime: "codex-app-server",
                rpcMethod: observation.rpcMethod,
                effort: observation.effort,
              },
              auditMetadata: {
                approvalPolicy: observation.approvalPolicy,
                sandboxMode: observation.sandboxMode,
                networkAccess: observation.networkAccess,
                retryWithoutMcp: observation.retryWithoutMcp,
                mcpObservation: observation.mcpObservation,
              },
            },
            limitations: observation.limitations,
            metadata: {
              source: "electron-main-before-codex-rpc",
              rpcMethod: observation.rpcMethod,
              effectiveRequestConfirmedByMain: true,
            },
            appVersion,
          },
        }));
        await backend.aiAuditAppendBatch(
          auditContext.expectedWorkspacePath,
          auditContext.projectId,
          events,
        );
      },
    });
    // Vivliostyle（バッチ5）: build/preview child、成果物token、tempをmain lifetime
    // で共有する。custom pathはnative確認を通したvivliostyle名だけを許可し、
    // 保存先はrendererから受けずnative dialogで選ぶ。
    const vivliostyle = createVivliostyleManager(broadcastBackendEvent, {
      authorizeExecutable: async (executable) => {
        const { response } = await dialog.showMessageBox({
          type: "warning",
          title: "Vivliostyle CLI実行の確認",
          message: "Vivliostyle CLIを実行しますか？",
          detail: [
            "Grimodexが次の実行ファイルを起動し、本の組版・プレビューを行います。",
            "自分で設定した信頼できるCLIであることを確認してください。",
            "",
            executable,
          ].join("\n"),
          buttons: ["許可", "キャンセル"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        return response === 0;
      },
      pickSavePath: (options) =>
        showSavePathDialog(getWindow("main") ?? null, options),
    });
    const updaterAvailability = resolveElectronUpdaterAvailability();
    if (app.isPackaged && !updaterAvailability.enabled) {
      console.log(`[grimodex-electron] ${updaterAvailability.reason}`);
    }
    const updater = createElectronUpdaterManager(broadcastMainEvent, {
      availability: updaterAvailability,
    });
    setWindowCloseCancelledListener(updater.cancelPendingInstall);
    const mozkeyInstaller = createMozkeyInstallerManager();
    const licenseValidation = createLicenseValidationScheduler(
      backend,
      broadcastBackendEvent,
      {
        startEnabled: shouldStartLicenseValidation(profileEgress),
      },
    );
    // D2a activation is main-owned: close and drain all main-owned external
    // transports before Native persists the restricted profile state (stage
    // 3, bounded). These callbacks never cross the renderer/preload contract.
    // The license check is not a participant: it keeps running (L-1, D-8);
    // Native picks the restricted client from the reservation on.
    // Mastra agent turn owner (MP-3c, DR-MP3-11, -12, -13). It reads the same
    // launch facts as the router's gate (one read, shared), so a launch the
    // gate keeps closed never loads the runtime: the loader refuses first. The
    // owner is created in every launch (it holds no turn and no runtime until a
    // start reaches it, which only an open gate allows).
    const mastraAgentTurnLaunch = nir1LocalGenerationLaunchFromApp();
    const mastraAgentTurnOpen = openMastraAgentTurnGate({
      seam: parseMastraAgentTurnCiSeam(mastraAgentTurnLaunch),
      isPackaged: mastraAgentTurnLaunch.isPackaged,
    });
    const mastraAgentLoader = createMastraAgentLoader({
      isOpen: () => mastraAgentTurnOpen,
    });
    // DR-A3-23 / DR 5-4b-2: the recording of agent runs stays closed until the
    // author approves enabling it together with the other flags of the release
    // candidate. Closed, no recorder, egress participant or timer is created
    // and the shutdown step below does nothing.
    const AGENT_RUN_RECORDING_ENABLED = false;
    // 開ける前に、旗 L（mastraAgentTurnOpen）と記録の旗（AGENT_RUN_RECORDING_ENABLED）を開き、
    // memoryRunRecorder を配線し、どちらの記録が持つかを決める。
    const MASTRA_MEMORY_OWNER_ENABLED = false;
    // A3 の記録の旗と 3-4② がそろってから開ける。
    const LEGACY_AGENT_APPROVAL_ENABLED = false;
    // Gate A2's approval waits: one instance, shared by the recording and the
    // approval wiring. The change sink is plugged in by the wiring; until then
    // the waits are empty and nothing is reported.
    const agentApprovalChangedSink: {
      current?: (change: AgentApprovalRunsChange) => void;
    } = {};
    const agentApprovalRuns = createAgentApprovalRuns({
      onChanged: (change) => agentApprovalChangedSink.current?.(change),
    });
    const agentApprovalWaits = createAgentApprovalWaits();
    agentApprovalChangedSink.current = createAgentApprovalChangedHandler({
      runs: agentApprovalRuns,
      waits: agentApprovalWaits,
      send: sendMainEventToWindow,
    });
    const agentApprovalWiring = createAgentApprovalIpcWiring({
      runs: agentApprovalRuns,
      waits: agentApprovalWaits,
      legacyApprovalEnabled: LEGACY_AGENT_APPROVAL_ENABLED,
    });
    // The flag is decided here, not inside the factory: closed, the factory is
    // never called. The modules stay in the bundle (the bundler does not fold
    // the constant); DR 5-4b-2 records the main.cjs byte count.
    const agentRunRecording: ProductAgentRunRecording =
      AGENT_RUN_RECORDING_ENABLED
        ? createProductAgentRunRecording({
            backend,
            profile: profileEgress,
            approvalRuns: agentApprovalRuns,
          })
        : {
            legacyRunRecording: { enabled: false },
            shutdown: async () => undefined,
          };
    const mastraTurnOwner = createMastraTurnOwner({
      open: mastraAgentTurnOpen,
      ...("recordingState" in agentRunRecording && {
        runRecording: agentRunRecording,
      }),
      ...mastraMemoryOwnerWiring({
        enabled: MASTRA_MEMORY_OWNER_ENABLED,
        open: mastraAgentTurnOpen,
        backend,
      }),
      approval: {
        runs: agentApprovalRuns,
        waits: agentApprovalWaits,
        recorder: agentRunRecording.approvalRecorder,
      },
      backend,
      tokenizer: createMainO200kTokenizer(() =>
        resolveMainTokenizerAssetPaths({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          mainDir: __dirname,
        }),
      ),
      secrets: keyStore,
      profile: profileEgress,
      loadRuntime: () => mastraAgentLoader.load(),
      loadReadBindings: () => import("./mastraTurnReadBindings.js"),
      issueWriteCapabilities: (
        senderId,
        args,
        response,
        writer,
        identity,
        deferActivation,
      ) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          args as unknown as CommandArgs,
          response,
          writer,
          identity as MainIssuedCallerIdentity,
          deferActivation,
          { issuer: "mastra" },
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      // D66: the proposal's plan link is wired with the flag. While the flag is
      // closed nothing is injected, and a proposal makes no plan read or write.
      sessionPlanProposal: SESSION_PLAN_TOOLS_OPEN
        ? {
            stagingIdOf: agentAuthorityStagingIdFor,
            link: linkSessionPlanProposal,
            settle: settleSessionPlanProposal,
          }
        : undefined,
      appVersion: app.getVersion(),
      log: (level, message) => {
        console[level](`[mastra-turn-owner] ${message}`);
      },
    });
    if (!profileEgress.unavailable) {
      // The turn owner is an egress participant: quiesce closes admission,
      // aborts what is reserved, and waits (inside the 30 s frame) for each
      // turn's terminal row, before Native persists the restriction.
      profileEgress.registerMainEgressParticipant(
        "mastra-turn-owner",
        (context) => mastraTurnOwner.quiesceForProfileEgress(context),
        () => mastraTurnOwner.forceStopForProfileEgress(),
      );
      profileEgress.registerMainEgressParticipant(
        "cli-ai",
        () => cliAi.quiesceForProfileEgress(),
        () => cliAi.disposeAll(),
      );
      profileEgress.registerMainEgressParticipant(
        "codex-app-server",
        () => codexApp.quiesceForProfileEgress(),
        () => codexApp.dispose(),
      );
      profileEgress.registerMainEgressParticipant(
        "vivliostyle",
        () => vivliostyle.quiesceForProfileEgress(),
        () => vivliostyle.disposeAll(),
      );
    }
    // 閉じている間は、記録の組み立てが返した値をそのまま router へ渡す。
    const { legacyRunRecording: recording, approvalRecorder } =
      agentRunRecording;
    const legacyRunRecording: LegacyRunRecording =
      LEGACY_AGENT_APPROVAL_ENABLED &&
      backend &&
      recording.enabled &&
      approvalRecorder
        ? {
            ...recording,
            approvalHold: createLegacyAgentApprovalHold({
              backend,
              profile: profileEgress,
              recorder: approvalRecorder,
              runs: agentApprovalRuns,
              waits: agentApprovalWaits,
            }),
            ...(recording.lifecycle && {
              lifecycle: {
                ...recording.lifecycle,
                approvalResume: createAgentApprovalResume({
                  backend,
                  profile: profileEgress,
                  recorder: approvalRecorder,
                  runs: agentApprovalRuns,
                  waits: agentApprovalWaits,
                }),
              },
            }),
          }
        : recording;
    // DA-2 (DR-DA2-17, DR-DA2-18): the activation's notices. Stage 2 resets
    // every window title to the product name and ends the streams in flight
    // with a typed terminal; every change reaches every window as a closed
    // state; becoming unavailable stops the periodic license check (P2-4).
    const aiStreamTerminals = createAiStreamTerminalTracker({
      send: sendAiStreamTerminalToWindow,
    });
    profileEgress.onStatusChange(
      createProfileEgressStatusNotifier({
        resetWindowTitles,
        terminateAiStreams: () => aiStreamTerminals.terminateAll(),
        disposeLicenseValidation: () => licenseValidation.dispose(),
        broadcast: broadcastMainEvent,
      }),
    );
    let narrativeMaintenanceTriggers: NarrativeMaintenanceTriggerCoordinator | null =
      null;
    const narrativeFreshness = createNarrativeFreshnessScheduler(backend, {
      onCutoverNotReady: () => {
        narrativeMaintenanceTriggers?.requestBeforeCutoverPreparation();
      },
      onCycleCompleted: (observation) => {
        void Promise.resolve(
          narrativeMaintenanceCiHeldFreshnessWriter?.recordFreshness(
            observation,
          ),
        ).catch((error: unknown) => {
          // Held Freshness is a CI-only acceptance artifact. A failed observer
          // must remain diagnostic and never become an unhandled rejection in
          // an otherwise healthy production scheduler.
          console.warn(
            "[narrative-freshness] held-freshness receipt failed:",
            error,
          );
        });
      },
    });
    // Main-only system-work seam. Trigger discovery is owned by this process;
    // renderer/preload never supplies project scope, paths, or phase data.
    const { scheduler: narrativeMaintenance, coordinator } =
      bootstrapNarrativeMaintenance(backend, narrativeMaintenanceCiSeam);
    narrativeMaintenanceTriggers = coordinator;
    licenseValidation.start();
    // packaged のときだけ、初回の取得は 30 秒後の背景（起動・描画を待たせない）。設定が無効なら cache を削除する。
    modelCapability.start();
    if (!shouldDisableNarrativeFreshnessForLaunch(narrativeMaintenanceCiSeam)) {
      narrativeFreshness.start();
    }
    // Electron can emit `will-quit` as soon as app.close()/app.quit() is
    // requested, before the renderer's close-veto protocol has completed its
    // genesis prelude and strict persistence drain. Keep the promise that
    // represents the main window's actual teardown separate from the Native
    // lifecycle shutdown so Native cannot enter Transition while the
    // renderer still needs its workspace authority to flush.
    let rendererTeardown: Promise<void> = Promise.resolve();
    // PUB-G #36 (DR-PUBG-36-1): each window reports whether it still holds
    // unsaved edits; a fatal shutdown failure asks before it calls exit(1).
    const unsavedEditsGuard = cancelInstallOnStay(
      createUnsavedEditsGuard({
        isOwnerAlive: (ownerId) => {
          const target = webContents.fromId(ownerId);
          return target !== undefined && !target.isDestroyed();
        },
        liveWindowCount: () =>
          BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed())
            .length,
        confirm: () => showUnsavedFatalExitDialog(dialog),
        notifyRetained: (ownerId, channel, payload) =>
          sendMainEventToWindow(ownerId, channel, payload),
      }),
      updater,
    );
    const quitFinalizer = createNarrativeMaintenanceQuitFinalizer({
      confirmFatalExit: () => unsavedEditsGuard.confirmBeforeFatalExit(),
      waitForAllWindowsClosed: async (signal) => {
        await Promise.all([
          rendererTeardown,
          waitForAllWindowsClosed(() => BrowserWindow.getAllWindows(), signal),
        ]);
      },
      dispose: async () => {
        // Native shutdown observes Open/Restore through the shared lifecycle
        // owner. Always issue that idempotent request even when the scheduler
        // cannot produce its terminal receipt; otherwise an independent
        // scheduler failure could strand an active workspace worker outside
        // the shutdown observation budget.
        // Discovery may still enqueue recovery work while Freshness is
        // joining an in-flight Native cycle. Start the independent producer
        // shutdowns together, but make maintenance disposal wait for
        // Freshness to join before it performs its final recovery drain.
        // Otherwise a Freshness cycle could create a descriptor immediately
        // after maintenance observed `none`, leaving Native close with an
        // unpumped process-local owner.
        const coordinatorResult = Promise.resolve()
          .then(() => narrativeMaintenanceTriggers?.dispose())
          .then(
            () => undefined,
            (error) => error,
          );
        // Freshness is a separate main-owned producer, but its in-flight
        // Native cycle is still a lifecycle participant. Join it before
        // request_shutdown so a cooperative stop is observed as a normal
        // terminal cycle instead of being converted into a RecoveryRequired
        // descriptor while the application is already closing.
        const freshnessResult = Promise.resolve()
          .then(() => narrativeFreshness.dispose())
          .then(
            () => undefined,
            (error) => error,
          );
        const schedulerResult = freshnessResult
          .then(() => narrativeMaintenance?.dispose())
          .then(
            () => undefined,
            (error) => error,
          );
        // The Mastra turn owner ends its turns (their ambiguous terminals are
        // written while the workspace is still open) before Native's shutdown;
        // bounded by T_quit, idempotent, never rejects (DR-MP3-13).
        const mastraResult = Promise.resolve().then(() =>
          mastraTurnOwner.shutdown(),
        );
        const nativeResult = Promise.all([
          rendererTeardown,
          coordinatorResult,
          schedulerResult,
          freshnessResult,
          mastraResult,
        ])
          // The recorded runs end after the renderer and the Mastra turns have
          // finished their notices and before Native shuts down (DR 5-4b-2).
          // Bounded, idempotent, never rejects. It is not in `complete`: that
          // starts at once, in parallel, and would end the runs too early.
          .then(() => agentRunRecording.shutdown())
          .then(() => backend?.shutdownWorkspaceLifecycle?.())
          .then(
            () => undefined,
            (error) => error,
          );
        const schedulerError = await schedulerResult;
        let nativeError = await nativeResult;
        // Native may observe an admitted maintenance delivery before the
        // scheduler has finished its cancellation/ACK handoff.  A failed
        // `publish_closed` at that boundary is not terminal proof of a
        // failed shutdown: once the scheduler has retired its exact delivery
        // record, re-observe the same idempotent Native shutdown request.
        // Keep this retry inside the single finalizer attempt so the bounded
        // observation budget remains the authority for termination.
        if (nativeError !== undefined && backend?.shutdownWorkspaceLifecycle) {
          nativeError = await Promise.resolve()
            .then(() => backend.shutdownWorkspaceLifecycle?.())
            .then(
              () => undefined,
              (error) => error,
            );
        }
        if (schedulerError !== undefined || nativeError !== undefined) {
          const failures = [schedulerError, nativeError].filter(
            (error): error is unknown => error !== undefined,
          );
          throw new AggregateError(
            failures,
            "workspace lifecycle shutdown did not reach a terminal receipt",
          );
        }
      },
      error: (error) => {
        console.error(
          "[grimodex-electron] narrative maintenance shutdown failed:",
          error,
        );
      },
      complete: {
        vivliostyle: () => vivliostyle.disposeAll(),
        licenseValidation: () => licenseValidation.dispose(),
        // 待ちは短い上限つきで、reject しない（失敗は fatal exit の判断に混ぜない）。
        modelCapability: () => modelCapability.dispose(),
        narrativeFreshness: () => narrativeFreshness.dispose(),
        narrativeMaintenanceTriggers: () =>
          narrativeMaintenanceTriggers?.dispose(),
        heldFreshnessWriter: () =>
          narrativeMaintenanceCiHeldFreshnessWriter?.dispose(),
        cliAi: () => cliAi.disposeAll(),
        codexApp: () => codexApp.dispose(),
        externalMount: () => externalMount.disposeAll(),
        // The same call as dispose's (idempotent), for a quit that reaches here without it.
        mastraTurnOwner: () => mastraTurnOwner.shutdown(),
      },
      quit: () =>
        updater.finishQuit({
          liveWindowCount: () =>
            BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed())
              .length,
          quit: () => app.quit(),
        }),
      exit: (code) => {
        console.error(
          "[grimodex-electron] maintenance shutdown could not be proven after bounded retries; exiting fatally",
        );
        app.exit(code);
      },
    });
    app.on("will-quit", (event) => {
      // DA-2 (L-3): an activation still in stage 2 or 3 does not go on to
      // Native's stages 4 and 5 once the app is quitting.
      profileEgress.noteAppQuitting();
      // The finalizer vetoes the current quit synchronously, then waits for a
      // validated Native terminal receipt before releasing the rest of the
      // process teardown. Reentrant will-quit events only observe the same
      // in-flight barrier.
      void quitFinalizer(event);
    });
    // API キー保管（バッチ3a）: safeStorage 暗号化 + ai-keys.json。has/save/delete は
    // shell ハンドラ、チャット送信のキー解決は dispatchInvoke へ secrets として注入。
    const sharedShellHandlers = {
      ...externalMount.handlers,
      ...buildKeyStoreShellHandlers(keyStore, readAiSettings),
      ...cliAi.handlers,
      ...vivliostyle.handlers,
      ...updater.handlers,
      ...mozkeyInstaller.handlers,
      ...mcpConfigHandlers,
      ...modelCapability.handlers,
    };
    // MG-1: Main's one-time confirmation. The pre-publication gate is closed
    // in every launch except an unpackaged `CI=true` evaluation launch that
    // carries the public owner token and a per-launch nonce; only that seam
    // opens it (once, here) and replaces the dialog's display and press.
    const bodyDeclarationCiSeam = await startBodyDeclarationCiSeam({
      seam: parseBodyDeclarationCiSeam(process.env, {
        isPackaged: app.isPackaged,
      }),
      backend,
      isPackaged: app.isPackaged,
      userDataDir: configuredUserDataDir,
    });
    // DA-2 (DR-DA2-10): the profile activation's journey seam. Inert unless
    // unpackaged, `CI=true`, the public owner token, a nonce, a response and
    // the journey's own userData (an override that is neither the
    // development nor the product data directory); only then is the `profile-activation` entry
    // opened, once, and the dialog replaced.
    const profileActivationCiSeam = startProfileActivationCiSeam({
      seam: parseProfileActivationCiSeam(process.env, {
        isPackaged: app.isPackaged,
        userDataDir: configuredUserDataDir,
        defaultUserDataDirs: defaultUserDataDirectoriesForApp(app),
      }),
      backend,
      isPackaged: app.isPackaged,
    });
    // One in-flight confirmation for the whole process, whatever its kind.
    const mainGrantInFlight = createMainGrantInFlight();
    const mainGrant = createMainGrantController({
      backend,
      confirm: bodyDeclarationCiSeam?.confirm,
      inFlight: mainGrantInFlight,
    });
    const profileActivation = createProfileActivationController({
      backend,
      gate: profileEgress,
      inFlight: mainGrantInFlight,
      confirm: profileActivationCiSeam?.confirm,
    });
    const codexOwnerLifecycleBound = new Set<number>();
    registerIpcRouter(
      backend,
      (win) => {
        if (win && !codexOwnerLifecycleBound.has(win.webContents.id)) {
          const ownerId = win.webContents.id;
          codexOwnerLifecycleBound.add(ownerId);
          const releaseOwner = (): void => {
            if (!codexOwnerLifecycleBound.delete(ownerId)) return;
            void codexApp.handleOwnerDestroyed(ownerId);
          };
          win.webContents.once("render-process-gone", releaseOwner);
          win.webContents.once("destroyed", releaseOwner);
        }
        return {
          ...sharedShellHandlers,
          ...(win ? codexApp.handlersForOwner(win.webContents.id) : {}),
          ...(win
            ? unsavedEditsGuard.handlersForOwner(win.webContents.id)
            : {}),
        };
      },
      keyStore,
      broadcastBackendEvent,
      narrativeMaintenanceCiSeam,
      profileEgress,
      licenseValidation,
      narrativeMaintenance ?? undefined,
      narrativeFreshness,
      mainGrant,
      profileActivation,
      aiStreamTerminals,
      mastraAgentTurnLaunch,
      mastraTurnOwner,
      legacyRunRecording,
      undefined,
      createPanelWorkspaceFollow({
        windows: panelWindowControl,
        readLifecycle: async () => {
          const raw = await backend?.getWorkspaceLifecycleView?.();
          return raw === undefined ? null : parseWorkspaceLifecycleView(raw);
        },
        readTrustedWorkspaces: async () => {
          const raw = await backend?.getGlobalSettings?.();
          const settings: unknown = raw === undefined ? null : JSON.parse(raw);
          const trusted = (settings as { trustedWorkspaces?: unknown } | null)
            ?.trustedWorkspaces;
          return Array.isArray(trusted) ? trusted : [];
        },
      }),
      agentApprovalWiring,
    );
    // TSFn 配線（backend.onEvent → 全窓 broadcast）を含む（§7.1、S7）。
    // 登録時に flush される backend:ready は窓生成前のため renderer には
    // 届かない（FE 購読者なしのデバッグチャネル — TSFn 実証は
    // workspace:opened が担う）。
    registerEventBus(
      backend,
      (channel, payload) => {
        observeMainBackendEvent(channel, payload);
        narrativeFreshness.handleBackendEvent(channel, payload);
        narrativeMaintenanceTriggers?.handleBackendEvent(channel, payload);
        // A replaced workspace binding ends the Mastra turns whose identity
        // is no longer issued (the profile gate has observed the event first).
        mastraTurnOwner.handleBackendEvent(channel, payload);
        if (channel === "workspace:opened") {
          void codexApp.handleWorkspaceChanged();
        }
      },
      profileEgress,
    );
    performance.mark("grimodex:electron-create-main-window");
    const mainWindow = createMainWindow();
    rendererTeardown = new Promise<void>((resolve) => {
      if (mainWindow.isDestroyed()) {
        resolve();
        return;
      }
      mainWindow.once("closed", resolve);
    });
    mainWindow.webContents.once("did-finish-load", () => {
      performance.mark("grimodex:renderer-finished-load");
      mainRendererReady = true;
      flushPendingWebEditorHandoff();
      // The event may have preceded renderer subscription.  Re-read the
      // main-only snapshot and publish it through the same revision validator;
      // a stale response cannot revive an old binding.
      void refreshWorkspaceLifecycleView(backend);
    });
    if (app.isPackaged && process.platform === "linux") {
      scheduleMcpSidecarWarmup(mainWindow, resolveMcpSidecar, (error) => {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(
          `[grimodex-electron] MCP sidecar background preparation failed: ${detail}`,
        );
      });
    }
    mainWindow.once("ready-to-show", () => {
      performance.mark("grimodex:electron-ready-to-show");
    });
  });

  // 単一アプリ窓の現行挙動に合わせ、macOS 含め全窓クローズで終了する（§6.5）。
  app.on("window-all-closed", () => {
    app.quit();
  });
}
