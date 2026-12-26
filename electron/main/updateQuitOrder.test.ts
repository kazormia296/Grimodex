import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type { CloseRequest } from "../shared/ipcContract.js";
import { createNarrativeMaintenanceQuitFinalizer } from "./narrativeMaintenanceShutdown.js";
import { createUnsavedEditsGuard } from "./unsavedEditsGuard.js";
import {
  cancelInstallOnStay,
  createElectronUpdaterManager,
} from "./updater.js";
import { createCloseVetoController } from "./windowChrome.js";

vi.mock("electron", () => ({ app: { isPackaged: true } }));
vi.mock("electron-updater", () => ({ autoUpdater: {} }));

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// electron-updater 6.8.9 の BaseUpdater と同じく、明示の起動と quit での起動を数える。
class QuitUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  quitAndInstallCalled = false;
  readonly launch = vi.fn<(silent: boolean) => void>();
  readonly quit = vi.fn(() => this.emit("quit", 0));
  failure?: Error;

  async checkForUpdates() {
    return { isUpdateAvailable: true, updateInfo: { version: "2.0.0" } };
  }

  async downloadUpdate() {
    if (this.autoInstallOnAppQuit) {
      this.once("quit", (code: number) => {
        if (this.quitAndInstallCalled) return;
        if (!this.autoInstallOnAppQuit) return;
        if (code !== 0) return;
        this.install(true);
      });
    }
    return ["update"];
  }

  private install(silent: boolean) {
    if (this.quitAndInstallCalled) return false;
    this.quitAndInstallCalled = true;
    this.launch(silent);
    if (this.failure) {
      this.emit("error", this.failure);
      return false;
    }
    return true;
  }

  quitAndInstall(silent = false) {
    if (this.install(silent)) setImmediate(this.quit);
    else this.quitAndInstallCalled = false;
  }
}

function createWindow(cancelled: () => void) {
  let closed = false;
  const requestClose = vi.fn<(request: CloseRequest) => void>();
  const issue = vi.fn((action: string) => {
    if (action === "close" && !controller.onCloseEvent()) return;
    closed = true;
    controller.dispose();
  });
  const controller = createCloseVetoController({
    requestClose,
    cancelled,
    issue,
    canIssue: () => !closed,
    confirm: async () => true,
  });
  controller.setHandlerRegistered(true);
  const last = () => requestClose.mock.calls.at(-1)![0];
  const reply = () => controller.onReply({ ...last(), veto: false });
  return {
    controller,
    requestClose,
    issue,
    alive: () => !closed,
    close() {
      if (!closed) controller.onCloseEvent();
    },
    save() {
      expect(last().phase).toBe("request");
      reply();
      expect(last().phase).toBe("continue");
      reply();
    },
    cancel() {
      expect(
        controller.control({ phase: "cancel", requestId: last().requestId }),
      ).toBe(true);
    },
    finish(discard = false) {
      expect(
        controller.control({
          phase: "continue",
          requestId: last().requestId,
          discard,
        }),
      ).toBe(true);
      expect(last().phase).toBe("final");
      reply();
      expect(closed).toBe(true);
    },
  };
}

function setup(packageType?: "deb" | "rpm") {
  const updater = new QuitUpdater();
  const warn = vi.fn();
  const releaseSingleInstanceLock = vi.fn();
  const quitApplication = vi.fn(() => {
    main.close();
    panel.close();
  });
  const manager = createElectronUpdaterManager(vi.fn(), {
    updater,
    warn,
    quitApplication,
    releaseSingleInstanceLock,
    platform: packageType ? "linux" : "win32",
    linuxPackageType: () => packageType ?? "",
    subscribeBeforeQuit: () => () => {},
  });
  const main = createWindow(manager.cancelPendingInstall);
  const panel = createWindow(manager.cancelPendingInstall);
  const liveWindowCount = () =>
    [main, panel].filter((win) => win.alive()).length;
  const guard = cancelInstallOnStay(
    createUnsavedEditsGuard({
      isOwnerAlive: main.alive,
      liveWindowCount,
      confirm: async () => "stay",
      notifyRetained: vi.fn(),
    }),
    manager,
  );
  const native = vi.fn(async () => {});
  const cleanup = vi.fn(async () => {});
  const exit = vi.fn((code: number) => {
    updater.emit("quit", code);
  });
  const finalize = createNarrativeMaintenanceQuitFinalizer({
    dispose: native,
    complete: { cleanup },
    // will-quit は窓が閉じた後に来る。
    waitForAllWindowsClosed: async () => {},
    maxAttempts: 1,
    exit,
    confirmFatalExit: () => guard.confirmBeforeFatalExit(),
    quit: () => manager.finishQuit({ liveWindowCount, quit: updater.quit }),
  });
  const restart = () => manager.handlers.updater_install({});
  async function downloadAndRestart() {
    await manager.handlers.updater_check({});
    await manager.handlers.updater_download({});
    await restart();
  }
  return {
    updater,
    warn,
    releaseSingleInstanceLock,
    quitApplication,
    main,
    panel,
    guard,
    native,
    cleanup,
    exit,
    restart,
    downloadAndRestart,
    willQuit: () => finalize({ preventDefault: vi.fn() }),
  };
}

describe("全窓の閉鎖と終了確認を待つ更新", () => {
  it.each(["Native", "独立 cleanup"])(
    "自動と手動の依頼をまとめ、両窓と最後の %s を待って一度だけ起動する",
    async (last) => {
      const h = setup();
      const { launch, quit } = h.updater;
      const first = barrier();
      const second = barrier();
      h.native.mockReturnValue(
        last === "Native" ? second.promise : first.promise,
      );
      h.cleanup.mockReturnValue(
        last === "Native" ? first.promise : second.promise,
      );
      await h.downloadAndRestart();
      expect(launch).not.toHaveBeenCalled();
      await h.restart();
      expect(h.main.requestClose).toHaveBeenCalledOnce();
      expect(h.panel.requestClose).toHaveBeenCalledOnce();
      h.main.save();
      h.panel.save();
      expect(launch).not.toHaveBeenCalled();
      h.main.finish();
      expect(launch).not.toHaveBeenCalled();
      h.panel.finish();
      expect(launch).not.toHaveBeenCalled();
      const done = h.willQuit();
      await h.willQuit();
      expect(h.native).toHaveBeenCalledOnce();
      expect(h.cleanup).toHaveBeenCalledOnce();
      expect(launch).not.toHaveBeenCalled();
      first.release();
      await nextTurn();
      expect(launch).not.toHaveBeenCalled();
      second.release();
      await done;
      expect(launch).toHaveBeenCalledExactlyOnceWith(false);
      expect(quit).not.toHaveBeenCalled();
      await nextTurn();
      expect(quit).toHaveBeenCalledTimes(2);
      expect(launch).toHaveBeenCalledOnce();
    },
  );

  it("予約中の再依頼も終了を要求し、installer は 1 回だけ起動する", async () => {
    const h = setup();
    await h.downloadAndRestart();
    await h.restart();
    expect(h.quitApplication).toHaveBeenCalledTimes(2);
    expect(h.updater.launch).not.toHaveBeenCalled();
    h.main.save();
    h.main.finish();
    h.panel.save();
    h.panel.finish();
    await h.willQuit();
    await nextTurn();
    expect(h.updater.launch).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("再依頼の終了要求が失敗しても、進行中の予約は残る", async () => {
    const h = setup();
    await h.downloadAndRestart();
    h.quitApplication.mockImplementationOnce(() => {
      throw new Error("quit failed");
    });
    await expect(h.restart()).rejects.toThrow();
    h.main.save();
    h.main.finish();
    h.panel.save();
    h.panel.finish();
    await h.willQuit();
    await nextTurn();
    expect(h.updater.launch).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("取消し後の再起動で、終了要求から閉鎖と終了確認をやり直す", async () => {
    const h = setup();
    await h.downloadAndRestart();
    h.main.save();
    h.main.cancel();
    expect(h.updater.launch).not.toHaveBeenCalled();
    await h.restart();
    expect(h.quitApplication).toHaveBeenCalledTimes(2);
    h.main.save();
    h.main.finish();
    h.panel.save();
    h.panel.finish();
    expect(h.updater.launch).not.toHaveBeenCalled();
    await h.willQuit();
    await nextTurn();
    expect(h.native).toHaveBeenCalledBefore(h.updater.launch);
    expect(h.cleanup).toHaveBeenCalledBefore(h.updater.launch);
    expect(h.updater.launch).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(["取消し", "renderer の退場", "stay"])(
    "%s で予約を落とし、次の通常終了で一度だけ silent 起動する",
    async (reason) => {
      const h = setup();
      await h.downloadAndRestart();
      if (reason === "stay") {
        await h.guard
          .handlersForOwner(1)
          .report_unsaved_edits({ hasUnsaved: true });
        h.native.mockRejectedValueOnce(new Error("Native"));
        await h.willQuit();
        expect(h.exit).not.toHaveBeenCalled();
      } else if (reason === "renderer の退場") {
        h.panel.controller.dispose();
        h.panel.controller.setHandlerRegistered(true);
      } else {
        h.panel.save();
        h.panel.cancel();
      }
      await nextTurn();
      expect(h.updater.quit).not.toHaveBeenCalled();
      expect(h.updater.launch).not.toHaveBeenCalled();
      h.main.close();
      h.panel.close();
      h.main.save();
      h.main.finish();
      h.panel.save();
      h.panel.finish();
      await h.willQuit();
      await nextTurn();
      expect(h.updater.autoInstallOnAppQuit).toBe(true);
      expect(h.updater.launch).toHaveBeenCalledExactlyOnceWith(true);
    },
  );

  it.each(["discard", "force"])(
    "%s 後ももう一方の閉鎖と終了確認まで予約を保つ",
    async (action) => {
      const h = setup();
      await h.downloadAndRestart();
      if (action === "discard") {
        h.main.save();
        h.main.finish(true);
      } else {
        h.main.controller.setUnresponsive(true);
        await nextTurn();
      }
      expect(h.main.issue).toHaveBeenCalledExactlyOnceWith(action);
      expect(h.main.alive()).toBe(false);
      expect(h.updater.launch).not.toHaveBeenCalled();
      h.panel.save();
      h.panel.finish();
      expect(h.updater.launch).not.toHaveBeenCalled();
      await h.willQuit();
      await nextTurn();
      expect(h.updater.launch).toHaveBeenCalledExactlyOnceWith(false);
    },
  );

  it("exit(1) では明示・silent とも起動しない", async () => {
    const h = setup();
    await h.downloadAndRestart();
    h.main.save();
    h.main.finish();
    h.panel.save();
    h.panel.finish();
    h.cleanup.mockRejectedValueOnce(new Error("cleanup"));
    await h.willQuit();
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(h.updater.quit).not.toHaveBeenCalled();
    expect(h.updater.launch).not.toHaveBeenCalled();
  });

  it.each(["deb", "rpm"] as const)(
    "%s: 保存と閉鎖の後、認証取消し・install 失敗は記録して終了する",
    async (type) => {
      const h = setup(type);
      const failure = new Error("install cancelled");
      h.updater.failure = failure;
      await h.downloadAndRestart();
      h.main.save();
      h.main.finish();
      h.panel.save();
      h.panel.finish();
      expect(h.updater.launch).not.toHaveBeenCalled();
      await h.willQuit();
      expect(h.warn).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        failure,
      );
      expect(h.updater.quitAndInstallCalled).toBe(false);
      expect(h.releaseSingleInstanceLock).not.toHaveBeenCalled();
      await nextTurn();
      expect(h.updater.quit).toHaveBeenCalledOnce();
      expect(h.updater.launch).toHaveBeenCalledExactlyOnceWith(false);
      const next = setup(type);
      await nextTurn();
      expect(next.updater.autoInstallOnAppQuit).toBe(true);
      expect(next.quitApplication).not.toHaveBeenCalled();
      expect(next.updater.launch).not.toHaveBeenCalled();
    },
  );

  it("起動後に届いた error は記録だけ行う", async () => {
    const h = setup();
    await h.downloadAndRestart();
    h.main.save();
    h.main.finish();
    h.panel.save();
    h.panel.finish();
    await h.willQuit();
    const failure = new Error("late error");
    await Promise.resolve();
    h.updater.emit("error", failure);
    await nextTurn();
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), failure);
    expect(h.updater.quitAndInstallCalled).toBe(true);
    expect(h.updater.launch).toHaveBeenCalledExactlyOnceWith(false);
  });
});

it("index.ts は窓と終了確認の取消しを予約につなぎ、成功時だけ finishQuit に渡す", () => {
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
    .replace(/\s+/g, " ");
  const listener = index.indexOf(
    "setWindowCloseCancelledListener(updater.cancelPendingInstall);",
  );
  expect(listener).toBeGreaterThan(-1);
  expect(listener).toBeLessThan(index.indexOf("createMainWindow()"));
  expect(index).toMatch(
    /const unsavedEditsGuard = cancelInstallOnStay\( createUnsavedEditsGuard\(\{ .*? \}\), updater, \);/,
  );
  expect(index).toContain(
    "confirmFatalExit: () => unsavedEditsGuard.confirmBeforeFatalExit(),",
  );
  expect(index).toContain(
    "quit: () => updater.finishQuit({ liveWindowCount: () => BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed()) .length, quit: () => app.quit(), }), exit:",
  );
  expect(index).not.toContain("updater.dispose");
});
