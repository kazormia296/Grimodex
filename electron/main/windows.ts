/**
 * BrowserWindow ファクトリ + label レジストリ + ウィンドウクローム配線
 * （設計書 §6、Phase 2 S6）。
 *
 * - メイン窓の生成パリティは §6.1 の表（純関数 buildMainWindowOptions —
 *   windowChrome.ts — が組み立て、window-state 復元がデフォルトに優先）
 * - §6.3: maximize/unmaximize/resize → `grim:window-resized` 通知
 * - §6.4: close veto 非同期プロトコル（純関数 createCloseVetoController）
 * - §6.7: windowState.ts 接続（resize/move の debounce 保存 + 復元）
 * - §6.1: メニュー方針（win/linux は null、macOS は zoom ロールなしの最小構成）
 * - §6.5: パネル別窓 panel-*（S7）— label 検証 + URL は main が組み立てる。
 *   メイン窓 closed で全パネル窓を閉じる（window-all-closed → quit は index.ts）
 */
import path from "node:path";

import { app, BrowserWindow, dialog, ipcMain, Menu, screen } from "electron";
import type { BrowserWindowConstructorOptions } from "electron";

import { IPC, isCloseControl, isCloseReply } from "../shared/ipcContract.js";
import { getBackend } from "./backend.js";
import { getDevRendererUrl } from "./devRendererUrl.js";
import type { PanelWindowControl } from "./panelWorkspaceFollow.js";
import { PROD_INDEX_URL } from "./protocol.js";
import {
  applicationMenuPolicy,
  buildMainWindowOptions,
  buildPanelUrl,
  buildPanelWindowOptions,
  createCloseVetoController,
  formatCloseVetoMark,
  isValidPanelLabel,
  PANEL_WINDOW_LABEL_PREFIX,
} from "./windowChrome.js";
import type { CloseVetoController } from "./windowChrome.js";
import { createWindowStateStore } from "./windowState.js";
import type { WindowStateStore } from "./windowState.js";

const registry = new Map<string, BrowserWindow>();

const closeStates = new WeakMap<Electron.WebContents, CloseVetoController>();

let windowCloseCancelled: (() => void) | undefined;

export function setWindowCloseCancelledListener(listener: () => void): void {
  windowCloseCancelled = listener;
}

export function resumeWindowClose(
  event: Electron.IpcMainInvokeEvent,
  control: unknown,
): boolean {
  return (
    isCloseControl(control) &&
    !!senderDocument(event) &&
    closeStates.get(event.sender)?.control(control) === true
  );
}

let stateStore: WindowStateStore | null = null;

/** index.html の `<title>` と同じ製品名（title の option がない窓の既定）。 */
const PRODUCT_WINDOW_TITLE = "Grimodex";

/**
 * パネル窓の title。renderer の title option は使わず、label（`panel-<id>`）から
 * 作る（feature 層の `buildPanelWindowOptions` と同じ「id の先頭を大文字」の名前）。
 * 固定中は label も renderer が選べる文字列なので製品名にする。
 */
export function resolvePanelWindowTitle(
  label: string,
  locked: boolean,
): string {
  if (locked) return PRODUCT_WINDOW_TITLE;
  const id = label.startsWith(PANEL_WINDOW_LABEL_PREFIX)
    ? label.slice(PANEL_WINDOW_LABEL_PREFIX.length)
    : "";
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : PRODUCT_WINDOW_TITLE;
}

/**
 * restricted または unavailable の間に true を返す（呼出しごとに読む）。
 * 供給されるまでは固定する側（fail closed）。
 */
let isWindowTitleLocked: () => boolean = () => true;

/**
 * K3/2 行 18（窓の title）: renderer の `document.title` で OS の窓の title
 * （タスクバー、alt-tab、同期 software が読みうる値）に値を載せられないよう、
 * restricted または unavailable の間は `page-title-updated` を取り消す。
 * unrestricted の挙動は変えない。Main の起動が gate の状態を供給する。
 */
export function setWindowTitleLock(
  provider: (() => boolean) | null | undefined,
): void {
  isWindowTitleLocked = provider ?? (() => true);
}

/**
 * 既存の全窓（パネル窓を含む）の title を製品名に戻す。activation の段 2 で、
 * 固定する前に renderer が変えた title も、label から作った panel の名前も、
 * restricted の間に固定する値（製品名）へそろえる（DA-2 DR-DA2-17、Negative (28)）。
 */
export function resetWindowTitles(): void {
  for (const win of registry.values()) {
    if (win.isDestroyed()) continue;
    win.setTitle(PRODUCT_WINDOW_TITLE);
  }
}

/** label に対応する生存中の窓を返す（破棄済みは undefined）。 */
export function getWindow(label: string): BrowserWindow | undefined {
  const win = registry.get(label);
  return win && !win.isDestroyed() ? win : undefined;
}

// 同じ窓名や WebContents でも、主文書が交替したら別の送信元。
const documents = new WeakMap<Electron.WebContents, symbol>();

export function senderDocument({
  sender,
  senderFrame,
}: Electron.IpcMainInvokeEvent) {
  if (senderFrame && !senderFrame.detached && senderFrame === sender.mainFrame)
    return documents.get(sender);
}

function track(label: string, win: BrowserWindow): void {
  registry.set(label, win);
  const sender = win.webContents;
  sender.on("did-navigate", () => documents.set(sender, Symbol()));
  win.on("closed", () => {
    documents.delete(sender);
    if (registry.get(label) === win) registry.delete(label);
  });
}

/** §6.1 メニュー方針: zoomHotkeysEnabled:false パリティ（zoom ロールなし）。 */
function applyApplicationMenu(): void {
  const policy = applicationMenuPolicy(process.platform);
  if (policy.kind === "null") {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(policy.roles.map((role) => ({ role }))),
  );
}

/**
 * クローム共通初期化（app ready 後、初回の窓生成時に 1 回だけ）:
 * - アプリケーションメニュー方針（§6.1）
 * - window-state store（§6.7）+ quit 時 flush
 * - close veto の renderer 応答チャネル（§6.4 手順 2/4 の受け口。
 *   送信元窓の主文書と問い合わせ番号を照合してから配送する）
 */
function ensureChrome(): WindowStateStore {
  if (stateStore) return stateStore;

  applyApplicationMenu();

  stateStore = createWindowStateStore(app.getPath("userData"));
  app.on("before-quit", () => stateStore?.flush());

  ipcMain.on(IPC.closeReply, (event, ...args: unknown[]) => {
    const [reply] = args;
    if (args.length === 1 && isCloseReply(reply) && senderDocument(event))
      closeStates.get(event.sender)?.onReply(reply);
  });
  ipcMain.on(IPC.closeHandlerChanged, (event, ...args: unknown[]) => {
    if (!senderDocument(event)) return;
    const [count] = args;
    closeStates
      .get(event.sender)
      ?.setHandlerRegistered(
        args.length === 1 &&
          typeof count === "number" &&
          Number.isSafeInteger(count) &&
          count > 0,
      );
  });

  return stateStore;
}

/**
 * 窓 1 枚ぶんのクローム配線（§6.3 / §6.4 / §6.7）。
 * パネル別窓（S7、§6.5）もこの関数を label 違いで再利用する想定。
 */
function attachWindowChrome(
  label: string,
  win: BrowserWindow,
  store: WindowStateStore,
): void {
  const sender = win.webContents;

  // restricted または unavailable の間は、renderer の document.title を窓の title に
  // 反映しない（呼出しのたびに gate の状態を読む）。
  win.on("page-title-updated", (event) => {
    if (isWindowTitleLocked()) event.preventDefault();
  });

  // §6.3: 既存の「onResized → isMaximized 再取得」（WindowControls.tsx）を
  // 無改修で動かす通知。maximize/unmaximize/fullscreen も Tauri の
  // onResized と同様に流し、renderer が native state を再取得できるようにする。
  const notifyResized = (): void => {
    if (!win.isDestroyed()) win.webContents.send(IPC.windowResized);
  };

  // F11 は renderer のフォーカス位置に依存しないアプリ窓の操作として扱う。
  // keyup / repeat も消費し、Chromium や renderer で二重に処理されるのを防ぐ。
  win.webContents.on("before-input-event", (event, input) => {
    const isF11 = input.key === "F11" || input.code === "F11";
    const hasModifier = input.shift || input.control || input.alt || input.meta;
    if (!isF11 || hasModifier) return;

    event.preventDefault();
    if (input.type !== "keyDown" || input.isAutoRepeat) return;

    win.setFullScreen(!win.isFullScreen());
  });

  // §6.7: 保存は store 側で 500ms debounce。getNormalBounds() により
  // maximized 中も「unmaximize 後に戻るサイズ」を保持する。
  const saveState = (): void => {
    if (win.isDestroyed() || win.isMinimized()) return;
    store.set(label, {
      bounds: win.getNormalBounds(),
      maximized: win.isMaximized(),
    });
  };

  win.on("resize", () => {
    notifyResized();
    saveState();
  });
  win.on("move", saveState);
  win.on("maximize", () => {
    notifyResized();
    saveState();
  });
  win.on("unmaximize", () => {
    notifyResized();
    saveState();
  });
  win.on("enter-full-screen", notifyResized);
  win.on("leave-full-screen", notifyResized);

  // §6.4: close veto 非同期プロトコル
  let navigating = false;
  let loadFailed = false;
  let forced = false;
  let passedClose: Electron.Event | undefined;
  const controller = createCloseVetoController({
    cancelled: () => windowCloseCancelled?.(),
    mark: (m) => {
      try {
        console.warn(formatCloseVetoMark(m));
      } catch {
        // 印は診断だけ。
      }
    },
    canIssue() {
      try {
        return (
          !navigating &&
          !loadFailed &&
          getWindow(label) === win &&
          !sender.isDestroyed() &&
          documents.has(sender) &&
          !sender.mainFrame.detached &&
          !sender.isLoadingMainFrame()
        );
      } catch {
        // 主枠の退場中は getter 自体が失敗する。
        return false;
      }
    },
    requestClose: (request) => sender.send(IPC.closeRequested, request),
    issue(action) {
      if (win.isDestroyed()) return;
      forced = action === "force";
      if (action !== "close") return win.destroy();
      try {
        win.close();
        if (passedClose?.defaultPrevented) controller.cancel();
      } finally {
        passedClose = undefined;
      }
    },
    async confirm(signal, kind) {
      const resumable = kind === "resumable";
      const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        title: PRODUCT_WINDOW_TITLE,
        message:
          "アプリが応答していないため、まだ閉じていません。保存を待たずに閉じた場合、未保存の変更を失うおそれがあります。" +
          (resumable
            ? "\nこの画面を開いたままにすると、応答が戻り次第、保存して閉じます。"
            : ""),
        detail:
          "Grimodex is not responding, so the window is still open. Closing without waiting for the save may lose unsaved changes." +
          (resumable
            ? "\nLeave this open and it will save and close once the app responds."
            : ""),
        buttons: [
          kind === "issued" ? "待つ / Wait" : "閉じるのをやめる / Don't close",
          "保存を待たずに閉じる / Close without saving first",
        ],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      return response === 1;
    },
  });
  closeStates.set(sender, controller);
  win.on("unresponsive", () => controller.setUnresponsive(true));
  win.on("responsive", () => controller.setUnresponsive(false));
  sender.on("will-navigate", (event) => {
    if (!event.isMainFrame || event.isSameDocument || !controller.pending())
      return;
    event.preventDefault();
    controller.navigating();
  });
  sender.on("did-start-navigation", (event) => {
    if (!event.isMainFrame || event.isSameDocument) return;
    navigating = true;
    controller.navigating();
  });
  sender.on("will-prevent-unload", () => {
    navigating = false;
    controller.cancel();
  });
  sender.on(
    "did-fail-load",
    (_event, code, _description, _url, isMainFrame) => {
      // エラー文書でも did-stop-loading は来る。ERR_ABORTED は元の文書に戻り得る。
      if (isMainFrame && code !== -3) loadFailed = true;
    },
  );
  sender.on("did-stop-loading", () => {
    navigating = false;
    controller.stoppedLoading();
  });
  // 文書交替時は同じ主枠でも登録・待ち・旧文書宛の取消を引き継がない。
  sender.on("did-navigate", () => {
    navigating = loadFailed = false;
    controller.dispose();
  });
  const retire = () => {
    documents.delete(sender);
    controller.dispose();
  };
  sender.on("render-process-gone", retire);
  sender.on("destroyed", retire);

  win.on("close", (e) => {
    if (controller.onCloseEvent()) passedClose = e;
    else e.preventDefault();
  });
  win.on("closed", () => {
    controller.dispose();
    closeStates.delete(sender);
    store.flush();
    // 固まった本体は pagehide も終了準備もできず、別窓が残れば quit も来ない。
    if (forced && label === "main" && !getWindow("main"))
      void getBackend()
        ?.imeExportSetActiveProject(null, null, "auto")
        .catch(() => {});
  });
}

/** 全窓共通の webPreferences（§5.1 セキュリティ前提）。 */
function buildWebPreferences(): BrowserWindowConstructorOptions["webPreferences"] {
  return {
    preload: path.join(__dirname, "preload.cjs"),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
  };
}

/**
 * ready-to-show または did-finish-load の早い方で表示し、復元位置を再適用
 * （メイン窓 / パネル窓共通）。show:false の窓では環境によって
 * ready-to-show が発火せず、非表示 renderer の rAF も停止して永久に表示不能に
 * なるため、document load 完了を安全な fallback とする。
 * maximize() は非表示窓を表示させる副作用があるため show の直前に行う。
 */
function showWhenReady(
  win: BrowserWindow,
  options: BrowserWindowConstructorOptions,
  startMaximized: boolean,
  inactive = false,
): void {
  let revealed = false;
  const reveal = (): void => {
    if (revealed || win.isDestroyed()) return;
    revealed = true;
    if (startMaximized) win.maximize();
    // maximize() already activates; otherwise keep focus where the user is.
    if (inactive) win.showInactive();
    else win.show();
    // map 後に WM が constructor の x/y を上書きする環境がある
    // （実測: XWayland + Mutter で同一 state から 0,0 化が非決定的に発生）。
    // 表示が落ち着いてから一度だけ復元位置を再適用する。Wayland では位置
    // 指定自体を WM が無視しうるため best-effort — Tauri の window-state
    // プラグインと同じ制約（サイズ復元は常に効く）。
    if (!startMaximized && options.x !== undefined && options.y !== undefined) {
      const { x, y } = options;
      setTimeout(() => {
        if (win.isDestroyed() || win.isMaximized() || win.isMinimized()) return;
        const current = win.getBounds();
        if (current.x !== x || current.y !== y) win.setPosition(x, y);
      }, 250);
    }
  };

  win.once("ready-to-show", reveal);

  win.webContents.on("did-finish-load", () => {
    // dev オーケストレータ / スモークスクリプトが起動確認に使うマーカーログ。
    console.log(
      `[grimodex-electron] renderer loaded: ${win.webContents.getURL()}`,
    );
    reveal();
  });
}

/**
 * メイン窓を生成する。既に生存していればフォーカスして返す。
 * tauri.conf.json とのパリティ + window-state 復元は §6.1 / §6.7
 * （組み立ては windowChrome.ts の純関数）。
 */
export function createMainWindow(): BrowserWindow {
  const existing = getWindow("main");
  if (existing) {
    existing.focus();
    return existing;
  }

  const store = ensureChrome();
  const { options, startMaximized } = buildMainWindowOptions({
    platform: process.platform,
    savedState: store.get("main"),
    displayWorkAreas: screen.getAllDisplays().map((d) => d.workArea),
  });

  const win = new BrowserWindow({
    ...options,
    webPreferences: buildWebPreferences(),
  });
  track("main", win);
  attachWindowChrome("main", win, store);
  showWhenReady(win, options, startMaximized);

  // §6.5: メイン窓 closed で全パネル窓を閉じる（残った窓が無くなれば
  // window-all-closed → app.quit()（index.ts）で終了する）。
  win.on("closed", () => {
    if (!getWindow("main")) closeAllPanelWindows();
  });

  const rendererUrl = getDevRendererUrl();
  if (rendererUrl) {
    void win.loadURL(rendererUrl);
  } else {
    // 本番ロード（§8 S8）: app://bundle/index.html（dist/ 配信は protocol.ts。
    // ハンドラ登録は index.ts が app ready 直後に行う）。
    void win.loadURL(PROD_INDEX_URL);
  }

  return win;
}

// ─────────────────────────────────────────────────────────────────────────────
// §6.5 パネル別窓（S7）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * パネル窓を開く（`grim:panel-open` の実体 — ipc.ts が shellCommands の
 * delegate として注入する）。
 * - label は `/^panel-[a-z0-9-]+$/` で検証（不正は throw → envelope エラー）
 * - URL は main が label から組み立てる（renderer 供給 URL 拒否 — §6.5）
 * - 既存窓があれば focus のみ（Tauri の openPanelWindow と同じ冪等挙動）
 * - window-state は label 別に復元/保存（attachWindowChrome を再利用）
 */
export function openPanelWindow(
  label: string,
  requested: { width?: unknown; height?: unknown; title?: unknown },
  inactive = false,
): void {
  if (!isValidPanelLabel(label)) {
    throw new Error(`invalid panel window label: ${String(label)}`);
  }
  const existing = getWindow(label);
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return;
  }

  const store = ensureChrome();
  // K3/2 行 18（窓の title）: renderer が渡す requested.title は信用しない。
  // 生成時の title も OS（タスクバー、alt-tab、作業時間記録 software）が読む値なので、
  // Main が label から決める。固定中（restricted／unavailable）は製品名のまま。
  const { options, startMaximized } = buildPanelWindowOptions({
    savedState: store.get(label),
    displayWorkAreas: screen.getAllDisplays().map((d) => d.workArea),
    requested: { width: requested.width, height: requested.height },
  });
  const title = resolvePanelWindowTitle(label, isWindowTitleLocked());
  options.title = title;

  const win = new BrowserWindow({
    ...options,
    webPreferences: buildWebPreferences(),
  });
  track(label, win);
  attachWindowChrome(label, win, store);
  showWhenReady(win, options, startMaximized, inactive);

  void win.loadURL(buildPanelUrl(getDevRendererUrl(), label));
}

/** DR-JF-14: how a workspace switch closes and restores the panel windows. */
export const panelWindowControl: PanelWindowControl = {
  panelLabelOf(win) {
    for (const [label, candidate] of registry) {
      if (candidate === win && label.startsWith(PANEL_WINDOW_LABEL_PREFIX))
        return label;
    }
    return null;
  },
  openLabels: () =>
    [...registry.keys()].filter(
      (label) =>
        label.startsWith(PANEL_WINDOW_LABEL_PREFIX) && getWindow(label),
    ),
  close(label, timeoutMs) {
    const win = getWindow(label);
    if (!win) return Promise.resolve(false);
    // The ordinary close: the renderer saves first, then closes itself.
    return new Promise((resolve) => {
      const onClosed = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        win.removeListener("closed", onClosed);
        resolve(false);
      }, timeoutMs);
      win.once("closed", onClosed);
      win.close();
    });
  },
  reopen(label) {
    // 主窓が閉じた後に作ると、別窓だけが残って app が終わらない。
    if (getWindow("main") && !getWindow(label))
      openPanelWindow(label, {}, true);
  },
};

/**
 * label のパネル窓が生存していれば focus して true（`grim:panel-focus-by-label`
 * の実体）。renderer 側 getWebviewWindowByLabel の存在確認に使われる。
 */
export function focusPanelWindow(label: string): boolean {
  if (!isValidPanelLabel(label)) return false;
  const win = getWindow(label);
  if (!win) return false;
  if (win.isMinimized()) win.restore();
  win.focus();
  return true;
}

/** label のパネル窓が存在するかを、復元・focus などの副作用なしで返す。 */
export function hasPanelWindow(label: string): boolean {
  return isValidPanelLabel(label) && getWindow(label) !== undefined;
}

/** 生存中の全パネル窓に close を要求する（veto プロトコル §6.4 を通る）。 */
function closeAllPanelWindows(): void {
  for (const [label, win] of [...registry]) {
    if (!label.startsWith(PANEL_WINDOW_LABEL_PREFIX)) continue;
    if (!win.isDestroyed()) win.close();
  }
}
