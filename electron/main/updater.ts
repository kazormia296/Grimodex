/**
 * Electron の自動更新を main process に閉じ込める manager。
 *
 * renderer には update metadata と byte progress だけを渡し、更新ファイルの
 * 取得・検証・install は electron-updater に委ねる。開発 build では updater を
 * 起動せず、check / download / install の全操作を明示的に拒否する。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { app } from "electron";
import { autoUpdater } from "electron-updater";

import type { ShellCommandHandlers } from "../shared/ipcContract.js";
import type { UnsavedEditsGuard } from "./unsavedEditsGuard.js";

const UPDATE_PROGRESS_CHANNEL = "updater:download-progress";
export const PACKAGE_CHANNEL_MARKER = "grimodex-package-channel";

type Broadcast = (channel: string, payload: unknown) => void;
type UpdaterListener = (...args: unknown[]) => void;

interface ReleaseNoteLike {
  note?: string | null;
}

interface UpdateInfoLike {
  version: string;
  releaseNotes?: string | ReadonlyArray<ReleaseNoteLike> | null;
}

interface UpdateCheckResultLike {
  isUpdateAvailable: boolean;
  updateInfo: UpdateInfoLike;
}

interface DownloadProgressLike {
  transferred: number;
  total: number;
}

/** electron-updater のテスト可能な最小構造。 */
export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(event: string, listener: UpdaterListener): unknown;
  removeListener(event: string, listener: UpdaterListener): unknown;
  checkForUpdates(): Promise<UpdateCheckResultLike | null>;
  downloadUpdate(): Promise<ReadonlyArray<string>>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface ElectronUpdateInfo {
  version: string;
  body: string | null;
}

export interface ElectronUpdaterManager {
  handlers: ShellCommandHandlers;
  cancelPendingInstall(): void;
  finishQuit(options: { liveWindowCount(): number; quit(): void }): void;
  /** listener と進行中 operation の待機を回収する。 */
  dispose(): void;
}

interface ElectronUpdaterDependencies {
  updater?: AutoUpdaterLike;
  isPackaged?: boolean;
  availability?: ElectronUpdaterAvailability;
  warn?: (message: string, cause?: unknown) => void;
  platform?: NodeJS.Platform;
  releaseSingleInstanceLock?: () => void;
  linuxPackageType?: () => string;
  quitApplication?: () => void;
  subscribeBeforeQuit?: (listener: () => void) => () => void;
}

export interface ElectronUpdaterAvailability {
  enabled: boolean;
  reason: string;
}

interface UpdaterAvailabilityOptions {
  isPackaged?: boolean;
  resourcesPath?: string;
  readMarker?: (markerPath: string) => string;
}

/**
 * Detect packages managed by an external package manager. The Arch PKGBUILD
 * writes an explicit marker because its payload originates from a `.deb` and
 * would otherwise make electron-updater invoke `dpkg` on an Arch host.
 */
export function resolveElectronUpdaterAvailability(
  options: UpdaterAvailabilityOptions = {},
): ElectronUpdaterAvailability {
  const isPackaged = options.isPackaged ?? app.isPackaged;
  if (!isPackaged) {
    return {
      enabled: false,
      reason: "Electron updater is unavailable in development builds",
    };
  }

  const markerPath = path.join(
    options.resourcesPath ?? process.resourcesPath,
    PACKAGE_CHANNEL_MARKER,
  );
  let channel: string;
  try {
    channel = (options.readMarker ?? ((file) => readFileSync(file, "utf8")))(
      markerPath,
    ).trim();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return { enabled: true, reason: "Electron updater is available" };
    }
    return {
      enabled: false,
      reason: `Electron updater package marker cannot be read: ${markerPath}`,
    };
  }

  if (channel === "arch") {
    return {
      enabled: false,
      reason:
        "Electron updater is disabled for Arch packages; update with pacman or an AUR helper",
    };
  }
  return {
    enabled: false,
    reason: `Electron updater package channel is unsupported: ${channel || "<empty>"}`,
  };
}

export function cancelInstallOnStay(
  guard: UnsavedEditsGuard,
  manager: Pick<ElectronUpdaterManager, "cancelPendingInstall">,
): UnsavedEditsGuard {
  return {
    ...guard,
    async confirmBeforeFatalExit() {
      const decision = await guard.confirmBeforeFatalExit();
      if (decision === "stay") manager.cancelPendingInstall();
      return decision;
    },
  };
}

function isAppImage(
  readType = () =>
    readFileSync(path.join(process.resourcesPath, "package-type"), "utf8"),
): boolean {
  try {
    return !["deb", "rpm", "pacman"].includes(readType().trim());
  } catch (cause) {
    return (cause as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function releaseNotesToBody(
  notes: UpdateInfoLike["releaseNotes"],
): string | null {
  if (typeof notes === "string") return notes || null;
  if (!Array.isArray(notes)) return null;
  const body = notes
    .map((entry) => entry.note?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n");
  return body || null;
}

function normalizeProgress(info: DownloadProgressLike): {
  downloaded: number;
  total: number;
} {
  const total =
    Number.isFinite(info.total) && info.total > 0 ? Math.floor(info.total) : 0;
  const transferred =
    Number.isFinite(info.transferred) && info.transferred > 0
      ? Math.floor(info.transferred)
      : 0;
  return {
    downloaded: total > 0 ? Math.min(transferred, total) : transferred,
    total,
  };
}

function createDevelopmentUpdater(): AutoUpdaterLike {
  return {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    on: () => undefined,
    removeListener: () => undefined,
    checkForUpdates: () =>
      Promise.reject(
        new Error("Electron updater is unavailable in development builds"),
      ),
    downloadUpdate: () =>
      Promise.reject(
        new Error("Electron updater is unavailable in development builds"),
      ),
    quitAndInstall: () => undefined,
  };
}

/**
 * 操作単位の single-flight と error event のスコープを持つ updater manager。
 * electron-updater の `error` は次の操作へ持ち越さず、その時点で進行中の操作だけを
 * reject する（EventEmitter の未処理 error による main process crash も防ぐ）。
 */
export function createElectronUpdaterManager(
  broadcast: Broadcast,
  dependencies: ElectronUpdaterDependencies = {},
): ElectronUpdaterManager {
  const isPackaged = dependencies.isPackaged ?? app.isPackaged;
  const availability = dependencies.availability ?? {
    enabled: isPackaged,
    reason: isPackaged
      ? "Electron updater is available"
      : "Electron updater is unavailable in development builds",
  };
  // Accessing electron-updater's singleton constructs a platform updater and
  // validates app.getVersion(). A development Electron CLI reports `0.0`, so
  // even touching the singleton would throw before the first window exists.
  const updater =
    dependencies.updater ??
    (isPackaged && availability.enabled
      ? (autoUpdater as unknown as AutoUpdaterLike)
      : createDevelopmentUpdater());
  const warn =
    dependencies.warn ??
    ((message: string, cause?: unknown) => {
      console.warn(message, cause);
    });
  const platform = dependencies.platform ?? process.platform;
  const releaseSingleInstanceLock =
    dependencies.releaseSingleInstanceLock ??
    (() => app.releaseSingleInstanceLock());
  const quitApplication = dependencies.quitApplication ?? (() => app.quit());
  const subscribeBeforeQuit =
    dependencies.subscribeBeforeQuit ??
    ((listener: () => void) => {
      app.on("before-quit", listener);
      return () => app.removeListener("before-quit", listener);
    });

  // download 開始だけは main manager が明示操作に限定する。install-on-quit は
  // electron-updater の platform 固有フロー（特に Squirrel.Mac）を維持する。
  updater.autoDownload = false;

  let disposed = false;
  let availableUpdate: ElectronUpdateInfo | null = null;
  let downloaded = false;
  let pendingInstall = false;
  let installerStarted = false;
  let quitAttemptObserved = false;
  let downloadActive = false;
  let checkInFlight: Promise<ElectronUpdateInfo | null> | null = null;
  let downloadInFlight: Promise<null> | null = null;
  let installInFlight: Promise<null> | null = null;
  const errorWaiters = new Set<(cause: Error) => void>();

  const onUpdaterError: UpdaterListener = (cause) => {
    const error = toError(cause);
    if (errorWaiters.size === 0) {
      if (platform === "darwin" && installerStarted && downloaded) {
        // macOS は取得済みの更新を保ち、次の起動要求を受け付ける。
        installerStarted = false;
        quitAttemptObserved = false;
        resetElectronUpdaterInstallGuard();
        warn(
          "Electron updater failed after the install request; the update remains retryable",
          error,
        );
        return;
      }
      warn(
        "Electron updater emitted an error outside an active operation",
        error,
      );
      return;
    }
    for (const reject of [...errorWaiters]) reject(error);
  };

  const onDownloadProgress: UpdaterListener = (value) => {
    if (disposed || !isPackaged || !downloadActive) return;
    if (typeof value !== "object" || value === null) return;
    const info = value as Partial<DownloadProgressLike>;
    if (
      typeof info.transferred !== "number" ||
      typeof info.total !== "number"
    ) {
      return;
    }
    broadcast(
      UPDATE_PROGRESS_CHANNEL,
      normalizeProgress(info as DownloadProgressLike),
    );
  };

  updater.on("error", onUpdaterError);
  updater.on("download-progress", onDownloadProgress);
  const unsubscribeBeforeQuit = subscribeBeforeQuit(() => {
    quitAttemptObserved = true;
  });

  function ensureActive(): void {
    if (disposed) throw new Error("Electron updater manager has been disposed");
  }

  function ensurePackaged(): void {
    ensureActive();
    if (!isPackaged) {
      throw new Error("Electron updater is unavailable in development builds");
    }
    if (!availability.enabled) {
      throw new Error(availability.reason);
    }
  }

  function resetElectronUpdaterInstallGuard(): void {
    // electron-updater 6.8.x の BaseUpdater は async spawn error で
    // quitAndInstallCalled を戻さない。package は exact pin 済み。error 後に同じ
    // downloaded artifact を再試行できるよう、存在する実装だけ guard を戻す。
    const internal = updater as AutoUpdaterLike & {
      quitAndInstallCalled?: unknown;
    };
    if (internal.quitAndInstallCalled === true) {
      internal.quitAndInstallCalled = false;
    }
  }

  async function runWithUpdaterErrors<T>(
    action: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    ensureActive();
    let rejectForUpdaterError: ((cause: Error) => void) | null = null;
    const updaterError = new Promise<never>((_resolve, reject) => {
      rejectForUpdaterError = (cause) => reject(cause);
    });
    const rejectOperation = rejectForUpdaterError;
    if (!rejectOperation) {
      throw new Error(`Update ${action} failed to initialize`);
    }
    errorWaiters.add(rejectOperation);
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          ensureActive();
          return operation();
        }),
        updaterError,
      ]);
    } catch (cause) {
      throw new Error(`Update ${action} failed: ${toError(cause).message}`, {
        cause,
      });
    } finally {
      errorWaiters.delete(rejectOperation);
    }
  }

  function check(): Promise<ElectronUpdateInfo | null> {
    ensurePackaged();
    if (downloadInFlight) {
      return Promise.reject(
        new Error("Cannot check for updates while a download is in progress"),
      );
    }
    if (checkInFlight) return checkInFlight;
    // quitAndInstall 後に close veto でアプリが残った場合も、downloaded state を
    // 新しい check で消さない。再終了要求に使う同じ update metadata を返す。
    if (downloaded) return Promise.resolve(availableUpdate);

    const operation = (async (): Promise<ElectronUpdateInfo | null> => {
      const result = await runWithUpdaterErrors("check", () =>
        updater.checkForUpdates(),
      );
      ensureActive();
      if (!result?.isUpdateAvailable) {
        availableUpdate = null;
        downloaded = false;
        installerStarted = false;
        quitAttemptObserved = false;
        return null;
      }
      const update = {
        version: result.updateInfo.version,
        body: releaseNotesToBody(result.updateInfo.releaseNotes),
      };
      availableUpdate = update;
      downloaded = false;
      installerStarted = false;
      quitAttemptObserved = false;
      return update;
    })();
    checkInFlight = operation;
    void operation.then(
      () => {
        if (checkInFlight === operation) checkInFlight = null;
      },
      () => {
        if (checkInFlight === operation) checkInFlight = null;
      },
    );
    return operation;
  }

  function download(): Promise<null> {
    ensurePackaged();
    if (downloadInFlight) return downloadInFlight;
    if (checkInFlight) {
      return Promise.reject(
        new Error("Cannot download an update while a check is in progress"),
      );
    }
    if (!availableUpdate) {
      return Promise.reject(new Error("No update is available to download"));
    }
    if (downloaded) return Promise.resolve(null);

    downloadActive = true;
    const operation = (async (): Promise<null> => {
      try {
        await runWithUpdaterErrors("download", () => updater.downloadUpdate());
        ensureActive();
        downloaded = true;
        return null;
      } catch (cause) {
        downloaded = false;
        throw cause;
      } finally {
        downloadActive = false;
      }
    })();
    downloadInFlight = operation;
    void operation.then(
      () => {
        if (downloadInFlight === operation) downloadInFlight = null;
      },
      () => {
        if (downloadInFlight === operation) downloadInFlight = null;
      },
    );
    return operation;
  }

  function install(): Promise<null> {
    ensurePackaged();
    if (installInFlight) return installInFlight;
    if (checkInFlight || downloadInFlight) {
      return Promise.reject(
        new Error("Cannot install an update while an operation is in progress"),
      );
    }
    if (!downloaded) {
      return Promise.reject(
        new Error("No downloaded update is ready to install"),
      );
    }

    const operation = (async (): Promise<null> => {
      if (platform !== "darwin") {
        if (installerStarted) return null;
        // 予約中の再依頼も終了を要求する（進行中の試行があれば合流する）。
        const alreadyReserved = pendingInstall;
        pendingInstall = true;
        try {
          quitApplication();
        } catch (cause) {
          // 再依頼の失敗では、進行中の予約を残す。
          pendingInstall = alreadyReserved;
          throw cause;
        }
        return null;
      }
      if (installerStarted) {
        // 最初の quitAndInstall は installer を既に spawn 済み。close veto 後の
        // 再試行で同メソッドを呼ぶと electron-updater 内部 guard に無視されるため、
        // app.quit だけを再要求する。downloaded state は process 終了まで保持する。
        // macOS は quitAndInstall 後に Squirrel が update を取得してから quit する。
        // before-quit がまだ一度も来ていない間は「veto」と誤認して先に終了しない。
        if (!quitAttemptObserved) return null;
        try {
          quitApplication();
        } catch (cause) {
          throw new Error(
            `Update quit retry failed: ${toError(cause).message}`,
            {
              cause,
            },
          );
        }
        return null;
      }

      // 次の turn までに届く error は、この起動要求の reject に変換する。
      quitAttemptObserved = false;
      try {
        await runWithUpdaterErrors("install", async () => {
          updater.quitAndInstall(false, true);
          await new Promise<void>((resolve) => setImmediate(resolve));
        });
      } catch (cause) {
        quitAttemptObserved = false;
        resetElectronUpdaterInstallGuard();
        throw cause;
      }
      ensureActive();
      installerStarted = true;
      return null;
    })();
    installInFlight = operation;
    void operation.then(
      () => {
        if (installInFlight === operation) installInFlight = null;
      },
      () => {
        if (installInFlight === operation) installInFlight = null;
      },
    );
    return operation;
  }

  return {
    handlers: {
      updater_check: () => check(),
      updater_download: () => download(),
      updater_install: () => install(),
    },
    cancelPendingInstall() {
      pendingInstall = false;
    },
    finishQuit({ liveWindowCount, quit }) {
      const reserved = pendingInstall;
      pendingInstall = false;
      const finish = () => {
        try {
          quit();
        } catch (cause) {
          warn("Electron updater quit failed", cause);
        }
      };
      try {
        if (platform === "darwin" || !reserved || liveWindowCount() > 0) {
          return finish();
        }
        installerStarted = true;
        updater.autoInstallOnAppQuit = false;
        if (platform === "linux" && isAppImage(dependencies.linuxPackageType)) {
          releaseSingleInstanceLock();
        }
        updater.quitAndInstall(false, true);
      } catch (cause) {
        warn("Electron updater install failed", cause);
      }
      // NSIS の spawn 結果と昇格の処理に 1 turn 渡してから終了する。
      setImmediate(finish);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      pendingInstall = false;
      downloadActive = false;
      const error = new Error("Electron updater manager has been disposed");
      for (const reject of [...errorWaiters]) reject(error);
      errorWaiters.clear();
      updater.removeListener("error", onUpdaterError);
      updater.removeListener("download-progress", onDownloadProgress);
      unsubscribeBeforeQuit();
    },
  };
}
