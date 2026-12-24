/**
 * windows.ts のパネル別窓配線の単体テスト（設計書 §6.5、Phase 2 S7 —
 * label 検証 / URL は main が組み立て / 既存窓の focus 再利用 /
 * メイン窓 closed で全パネル窓 close。vitest node 環境 + electron モック）。
 *
 * registry / window-state store は windows.ts のモジュール状態のため、
 * このファイル内の it は上から順に 1 本のライフサイクルとして進む。
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipcContract.js";

// ── electron モック ──────────────────────────────────────────────────────────

const userDataDir = mkdtempSync(path.join(os.tmpdir(), "grim-windows-panel-"));

const ipcMain = new EventEmitter();
const showMessageBox = vi.fn(
  async (_win: FakeBrowserWindow, _options: Electron.MessageBoxOptions) => ({
    response: 0,
  }),
);
const clearIme = vi.fn(async () => "{}");
vi.mock("./backend.js", () => ({
  getBackend: () => ({ imeExportSetActiveProject: clearIme }),
}));
const ipcRenderer = Object.assign(new EventEmitter(), { send: vi.fn() });
const exposeInMainWorld = vi.fn();
let nextWebContentsId = 1;

type Handler = (...args: unknown[]) => void;

class FakeBrowserWindow {
  static instances: FakeBrowserWindow[] = [];
  static delayNavigation = false;

  options: Record<string, unknown>;
  loadedUrl: string | null = null;
  destroyed = false;
  minimized = false;
  fullScreen = false;

  focus = vi.fn();
  show = vi.fn();
  showInactive = vi.fn();
  maximize = vi.fn();
  setFullScreen = vi.fn((active: boolean) => {
    this.fullScreen = active;
  });
  setPosition = vi.fn();
  restore = vi.fn(() => {
    this.minimized = false;
  });
  loadURL = vi.fn((url: string) => {
    this.loadedUrl = url;
    if (!FakeBrowserWindow.delayNavigation) this.web("did-navigate");
    return Promise.resolve();
  });

  webContents = {
    id: nextWebContentsId++,
    mainFrame: { detached: false },
    isDestroyed: () => this.destroyed,
    isLoadingMainFrame: vi.fn(() => false),
    send: vi.fn(),
    on: vi.fn(),
    getURL: () => this.loadedUrl ?? "",
  };

  private handlers = new Map<string, Handler[]>();
  private onceHandlers = new Map<string, Handler[]>();

  constructor(options: Record<string, unknown>) {
    this.options = options;
    FakeBrowserWindow.instances.push(this);
  }

  on(event: string, fn: Handler): this {
    const list = this.handlers.get(event) ?? [];
    list.push(fn);
    this.handlers.set(event, list);
    return this;
  }

  once(event: string, fn: Handler): this {
    const list = this.onceHandlers.get(event) ?? [];
    list.push(fn);
    this.onceHandlers.set(event, list);
    return this;
  }

  removeListener(event: string, fn: Handler): this {
    for (const map of [this.handlers, this.onceHandlers]) {
      map.set(
        event,
        (map.get(event) ?? []).filter((candidate) => candidate !== fn),
      );
    }
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const onceList = this.onceHandlers.get(event) ?? [];
    this.onceHandlers.delete(event);
    for (const fn of onceList) fn(...args);
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }

  web(event: string, ...args: unknown[]) {
    for (const [name, handler] of this.webContents.on.mock.calls) {
      if (event === name) handler(...args);
    }
  }

  destroy = vi.fn(() => {
    this.destroyed = true;
    this.web("destroyed");
    this.emit("closed");
  });

  /** 実 BrowserWindow の close 契約の近似: close → (veto なしなら) closed。 */
  close = vi.fn(() => {
    const event = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    this.emit("close", event);
    if (!event.defaultPrevented) {
      this.destroyed = true;
      this.emit("closed");
    }
  });

  isDestroyed(): boolean {
    return this.destroyed;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  isMaximized(): boolean {
    return false;
  }
  isFullScreen(): boolean {
    return this.fullScreen;
  }
  getBounds(): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: 480, height: 900 };
  }
  getNormalBounds(): { x: number; y: number; width: number; height: number } {
    return this.getBounds();
  }
}

vi.mock("electron", () => ({
  app: {
    getPath: () => userDataDir,
    on: vi.fn(),
    isPackaged: false,
  },
  BrowserWindow: FakeBrowserWindow,
  dialog: { showMessageBox },
  ipcMain,
  ipcRenderer,
  contextBridge: { exposeInMainWorld },
  Menu: {
    setApplicationMenu: vi.fn(),
    buildFromTemplate: vi.fn(),
  },
  screen: {
    getAllDisplays: () => [
      { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    ],
  },
}));

const {
  createMainWindow,
  focusPanelWindow,
  hasPanelWindow,
  openPanelWindow,
  panelWindowControl,
  resumeWindowClose,
  setWindowCloseCancelledListener,
} = await import("./windows.js");

const savedRendererUrl = process.env.ELECTRON_RENDERER_URL;

beforeAll(() => {
  process.env.ELECTRON_RENDERER_URL = "http://localhost:1430";
});

afterAll(() => {
  if (savedRendererUrl === undefined) {
    delete process.env.ELECTRON_RENDERER_URL;
  } else {
    process.env.ELECTRON_RENDERER_URL = savedRendererUrl;
  }
  rmSync(userDataDir, { recursive: true, force: true });
});

function panelInstances(): FakeBrowserWindow[] {
  return FakeBrowserWindow.instances.filter((w) =>
    String(w.loadedUrl).includes("window=panel"),
  );
}

describe("openPanelWindow / focusPanelWindow（§6.5）", () => {
  it("不正 label は throw する（envelope エラーに畳まれる契約）", () => {
    expect(() => openPanelWindow("main", {})).toThrow(
      /invalid panel window label/,
    );
    expect(() => openPanelWindow("panel-Codex?x=1", {})).toThrow(
      /invalid panel window label/,
    );
    expect(FakeBrowserWindow.instances).toHaveLength(0);
  });

  it("生成: URL は main が label から組み立てる（renderer 供給 URL なし）", () => {
    openPanelWindow("panel-codex", {
      width: 500,
      height: 700,
      title: "Codex",
    });

    expect(FakeBrowserWindow.instances).toHaveLength(1);
    const win = FakeBrowserWindow.instances[0];
    expect(win.loadURL).toHaveBeenCalledExactlyOnceWith(
      "http://localhost:1430/?window=panel&panel=codex",
    );
    expect(win.options.frame).toBe(false);
    expect(win.options.resizable).toBe(true);
    expect(win.options.transparent).toBe(false);
    expect(win.options.width).toBe(500);
    expect(win.options.height).toBe(700);
    const webPreferences = win.options.webPreferences as Record<
      string,
      unknown
    >;
    expect(webPreferences.contextIsolation).toBe(true);
    expect(webPreferences.sandbox).toBe(true);
    expect(webPreferences.nodeIntegration).toBe(false);
  });

  it("ready-to-show が来なくても did-finish-load で窓を表示する", () => {
    const win = FakeBrowserWindow.instances[0];
    expect(win.show).not.toHaveBeenCalled();

    const didFinishLoad = win.webContents.on.mock.calls.find(
      ([event]) => event === "did-finish-load",
    )?.[1] as (() => void) | undefined;
    expect(didFinishLoad).toBeTypeOf("function");
    didFinishLoad?.();
    expect(win.show).toHaveBeenCalledTimes(1);

    // 遅れて ready-to-show が届いても二重表示しない。
    win.emit("ready-to-show");
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  it("同一 label の再 open は新窓を作らず focus する（冪等）", () => {
    const win = FakeBrowserWindow.instances[0];
    win.minimized = true;

    openPanelWindow("panel-codex", { width: 480, height: 900, title: "Codex" });

    expect(FakeBrowserWindow.instances).toHaveLength(1);
    expect(win.restore).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
  });

  it("focusPanelWindow: 生存窓は focus して true、未知/不正 label は false", () => {
    const win = FakeBrowserWindow.instances[0];
    win.focus.mockClear();

    expect(focusPanelWindow("panel-codex")).toBe(true);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(focusPanelWindow("panel-missing")).toBe(false);
    expect(focusPanelWindow("not-a-panel")).toBe(false);
  });

  it("hasPanelWindow: focus せずに存在だけを返す", () => {
    const win = FakeBrowserWindow.instances[0];
    win.focus.mockClear();

    expect(hasPanelWindow("panel-codex")).toBe(true);
    expect(hasPanelWindow("panel-missing")).toBe(false);
    expect(hasPanelWindow("not-a-panel")).toBe(false);
    expect(win.focus).not.toHaveBeenCalled();
  });

  it("native fullscreen の出入りも renderer へ状態再取得通知を送る", () => {
    const win = FakeBrowserWindow.instances[0];
    win.webContents.send.mockClear();

    win.emit("enter-full-screen");
    win.emit("leave-full-screen");

    expect(win.webContents.send).toHaveBeenNthCalledWith(1, IPC.windowResized);
    expect(win.webContents.send).toHaveBeenNthCalledWith(2, IPC.windowResized);
  });

  it("plain F11 keydown は現在のアプリ窓の fullscreen を切り替える", () => {
    const win = FakeBrowserWindow.instances[0];
    const beforeInput = win.webContents.on.mock.calls.find(
      ([event]) => event === "before-input-event",
    )?.[1] as
      | ((
          event: { preventDefault: () => void },
          input: Record<string, unknown>,
        ) => void)
      | undefined;
    expect(beforeInput).toBeTypeOf("function");

    const enterEvent = { preventDefault: vi.fn() };
    beforeInput?.(enterEvent, {
      type: "keyDown",
      key: "F11",
      code: "F11",
      isAutoRepeat: false,
      shift: false,
      control: false,
      alt: false,
      meta: false,
    });
    expect(enterEvent.preventDefault).toHaveBeenCalledOnce();
    expect(win.setFullScreen).toHaveBeenLastCalledWith(true);

    const leaveEvent = { preventDefault: vi.fn() };
    beforeInput?.(leaveEvent, {
      type: "keyDown",
      key: "F11",
      code: "F11",
      isAutoRepeat: false,
      shift: false,
      control: false,
      alt: false,
      meta: false,
    });
    expect(leaveEvent.preventDefault).toHaveBeenCalledOnce();
    expect(win.setFullScreen).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ["keyup", { type: "keyUp", isAutoRepeat: false }],
    ["キーリピート", { type: "keyDown", isAutoRepeat: true }],
  ])("plain F11 の %s は消費するが再切替しない", (_label, overrides) => {
    const win = FakeBrowserWindow.instances[0];
    const beforeInput = win.webContents.on.mock.calls.find(
      ([event]) => event === "before-input-event",
    )?.[1] as
      | ((
          event: { preventDefault: () => void },
          input: Record<string, unknown>,
        ) => void)
      | undefined;
    expect(beforeInput).toBeTypeOf("function");

    win.setFullScreen.mockClear();
    const event = { preventDefault: vi.fn() };
    beforeInput?.(
      event,
      Object.assign(
        {
          type: "keyDown",
          key: "F11",
          code: "F11",
          isAutoRepeat: false,
          shift: false,
          control: false,
          alt: false,
          meta: false,
        },
        overrides,
      ),
    );

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(win.setFullScreen).not.toHaveBeenCalled();
  });

  it.each([
    ["別キー", { key: "F10", code: "F10" }],
    ["修飾付き", { control: true }],
  ])("%s は fullscreen shortcut として扱わない", (_label, overrides) => {
    const win = FakeBrowserWindow.instances[0];
    const beforeInput = win.webContents.on.mock.calls.find(
      ([event]) => event === "before-input-event",
    )?.[1] as
      | ((
          event: { preventDefault: () => void },
          input: Record<string, unknown>,
        ) => void)
      | undefined;
    expect(beforeInput).toBeTypeOf("function");

    win.setFullScreen.mockClear();
    const event = { preventDefault: vi.fn() };
    beforeInput?.(event, {
      type: "keyDown",
      key: "F11",
      code: "F11",
      isAutoRepeat: false,
      shift: false,
      control: false,
      alt: false,
      meta: false,
      ...overrides,
    });

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(win.setFullScreen).not.toHaveBeenCalled();
  });

  it("切替の間の閉じ直し（DR-JF-14）: 閉じるまで待ち、閉じなければ残し、focus を奪わず開き直す", async () => {
    createMainWindow();
    openPanelWindow("panel-map", {});
    const win = FakeBrowserWindow.instances.at(-1)!;
    expect(panelWindowControl.panelLabelOf(win)).toBe("panel-map");
    expect(panelWindowControl.openLabels()).toContain("panel-map");

    // 画面が閉じない（保存の失敗や確認中）窓は、上限で false。窓は残る。
    let refusing = true;
    win.on("close", (event) => {
      if (refusing) (event as { preventDefault(): void }).preventDefault();
    });
    vi.useFakeTimers();
    try {
      const waiting = panelWindowControl.close("panel-map", 50);
      await vi.advanceTimersByTimeAsync(50);
      await expect(waiting).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(hasPanelWindow("panel-map")).toBe(true);

    refusing = false;
    const { webContents: sender } = win;
    ipcMain.emit(
      IPC.closeHandlerChanged,
      { sender, senderFrame: sender.mainFrame },
      1,
    );
    const second = panelWindowControl.close("panel-map", 50);
    approve(win);
    await expect(second).resolves.toBe(true);
    expect(hasPanelWindow("panel-map")).toBe(false);
    expect(panelWindowControl.panelLabelOf(win)).toBeNull();

    panelWindowControl.reopen("panel-map");
    const reopened = FakeBrowserWindow.instances.at(-1)!;
    expect(reopened).not.toBe(win);
    reopened.emit("ready-to-show");
    expect(reopened.showInactive).toHaveBeenCalledTimes(1);
    expect(reopened.show).not.toHaveBeenCalled();
    // 既にある窓は触らない。
    panelWindowControl.reopen("panel-map");
    expect(reopened.focus).not.toHaveBeenCalled();
  });

  it("切替中は別窓の許可では閉じず、本人の veto 後の再要求と許可で閉じる", async () => {
    const main = createMainWindow().webContents;
    openPanelWindow("panel-notes", {});
    const panel = FakeBrowserWindow.instances.at(-1)!;
    const sender = panel.webContents;
    const event = { sender, senderFrame: sender.mainFrame };
    ipcMain.emit(IPC.closeHandlerChanged, event, 1);

    const closed = panelWindowControl.close("panel-notes", 1000);
    const first = { phase: "request", requestId: expect.any(Number) };
    expect(sender.send).toHaveBeenCalledExactlyOnceWith(
      IPC.closeRequested,
      first,
    );
    const request = sender.send.mock.calls[0][1];
    ipcMain.emit(
      IPC.closeReply,
      { sender: main, senderFrame: main.mainFrame },
      { ...request, veto: false },
    );
    expect(hasPanelWindow("panel-notes")).toBe(true);
    ipcMain.emit(IPC.closeReply, event, { ...request, veto: true });
    expect(hasPanelWindow("panel-notes")).toBe(true);

    panel.close();
    expect(sender.send).toHaveBeenNthCalledWith(3, IPC.closeRequested, first);
    const next = sender.send.mock.calls[2][1];
    expect(next.requestId).not.toBe(request.requestId);
    ipcMain.emit(IPC.closeReply, event, { ...request, veto: false });
    expect(hasPanelWindow("panel-notes")).toBe(true);
    approve(panel);
    await expect(closed).resolves.toBe(true);
    expect(hasPanelWindow("panel-notes")).toBe(false);
  });

  it("主窓は別窓として扱わない（DR-JF-14）", () => {
    const main = createMainWindow() as unknown as FakeBrowserWindow;
    expect(panelWindowControl.panelLabelOf(main)).toBeNull();
    expect(panelWindowControl.panelLabelOf(null)).toBeNull();
    expect(panelWindowControl.openLabels()).not.toContain("main");
  });

  it("メイン窓 closed で全パネル窓へ close が伝播し、registry から消える", () => {
    const main = createMainWindow() as unknown as FakeBrowserWindow;
    const panel = panelInstances()[0];
    expect(panel.destroyed).toBe(false);

    for (const { webContents: sender } of panelInstances().filter(
      (w) => !w.destroyed,
    ))
      ipcMain.emit(
        IPC.closeHandlerChanged,
        { sender, senderFrame: sender.mainFrame },
        1,
      );
    main.destroy();
    expect(panel.close).toHaveBeenCalled();
    expect(panel.destroyed).toBe(false);
    for (const win of panelInstances().filter((w) => !w.destroyed))
      approve(win);
    expect(panel.destroyed).toBe(true);
    expect(focusPanelWindow("panel-codex")).toBe(false);
  });

  it("主窓が閉じた後は別窓を開き直さない（DR-JF-14）", () => {
    const main = createMainWindow() as unknown as FakeBrowserWindow;
    main.destroyed = true;
    main.emit("closed");
    const before = FakeBrowserWindow.instances.length;

    panelWindowControl.reopen("panel-map");

    expect(FakeBrowserWindow.instances).toHaveLength(before);
  });
});

function approve(win: FakeBrowserWindow) {
  const sender = win.webContents;
  const { requestId } = sender.send.mock.calls.at(-1)![1];
  for (const phase of ["request", "continue"])
    ipcMain.emit(
      IPC.closeReply,
      { sender, senderFrame: sender.mainFrame },
      { requestId, phase, veto: false },
    );
  finish(win, requestId);
}

function finish(win: FakeBrowserWindow, requestId: number, discard = false) {
  const sender = win.webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  expect(
    resumeWindowClose(event as unknown as Electron.IpcMainInvokeEvent, {
      phase: "continue",
      requestId,
      discard,
    }),
  ).toBe(true);
  expect(sender.send).toHaveBeenLastCalledWith(IPC.closeRequested, {
    requestId,
    phase: "final",
    discard,
  });
  ipcMain.emit(IPC.closeReply, event, {
    requestId,
    phase: "final",
    discard,
    veto: false,
  });
}

// 1 文書ごとに preload を読み直し、登録数と返信を同じ IPC で windows.ts に戻す。
async function connectPreload(win: FakeBrowserWindow, veto: () => boolean) {
  vi.resetModules();
  ipcRenderer.removeAllListeners();
  const sender = win.webContents;
  sender.send.mockImplementation((channel: string, ...args: unknown[]) => {
    ipcRenderer.emit(channel, {}, ...structuredClone(args));
  });
  ipcRenderer.send.mockImplementation((channel: string, ...args: unknown[]) => {
    ipcMain.emit(
      channel,
      { sender, senderFrame: sender.mainFrame },
      ...structuredClone(args),
    );
  });
  await import("../preload/index.js");
  const bridge = exposeInMainWorld.mock.calls.at(-1)![1];
  bridge.windowControls.onCloseRequested(veto);
}

describe("終了の問い合わせ（windows.ts ↔ preload）", () => {
  it.each([
    ["主窓", false],
    ["主窓", true],
    ["切替中のパネル", false],
    ["切替中のパネル", true],
  ] as const)(
    "%s（再読込 %s）: veto は満了後も残り、再要求の許可は即閉じる",
    async (kind, reload) => {
      const panel = kind !== "主窓";
      if (panel) openPanelWindow("panel-roundtrip", {});
      else createMainWindow();
      const win = FakeBrowserWindow.instances.at(-1)!;
      if (reload) {
        const previous = vi.fn(() => false);
        await connectPreload(win, previous);
        await win.loadURL(win.loadedUrl!);
      }
      const veto = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
      await connectPreload(win, veto);
      vi.useFakeTimers();
      try {
        const closed = panel
          ? panelWindowControl.close("panel-roundtrip", 10000)
          : win.close();
        expect(veto).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ phase: "request" }),
        );
        vi.advanceTimersByTime(1501);
        expect(win.isDestroyed()).toBe(false);
        win.close();
        const { requestId } = win.webContents.send.mock.calls.at(-1)![1];
        finish(win, requestId);
        expect(veto.mock.calls.map(([m]) => m.phase)).toEqual([
          "request",
          "cancel",
          "request",
          "continue",
          "final",
        ]);
        expect(win.isDestroyed()).toBe(true);
        if (panel) await expect(closed).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  function pendingPanel(label: string) {
    openPanelWindow(label, {});
    const win = FakeBrowserWindow.instances.at(-1)!;
    const sender = win.webContents;
    const event = { sender, senderFrame: sender.mainFrame };
    ipcMain.emit(IPC.closeHandlerChanged, event, 1);
    win.close();
    const reply = { ...sender.send.mock.calls[0][1], veto: false };
    return { win, event, reply };
  }

  function expectDialog(kind: "resumable" | "cancelable" | "issued") {
    const message =
      "アプリが応答していないため、まだ閉じていません。保存を待たずに閉じた場合、未保存の変更を失うおそれがあります。";
    const detail =
      "Grimodex is not responding, so the window is still open. Closing without waiting for the save may lose unsaved changes.";
    expect(showMessageBox.mock.calls.at(-1)![1]).toMatchObject({
      message:
        kind === "resumable"
          ? message +
            "\nこの画面を開いたままにすると、応答が戻り次第、保存して閉じます。"
          : message,
      detail:
        kind === "resumable"
          ? detail +
            "\nLeave this open and it will save and close once the app responds."
          : detail,
      buttons: [
        kind === "issued" ? "待つ / Wait" : "閉じるのをやめる / Don't close",
        "保存を待たずに閉じる / Close without saving first",
      ],
      defaultId: 0,
      cancelId: 0,
    });
  }

  function holdUntilAbort() {
    showMessageBox.mockClear().mockImplementationOnce(
      (_win, { signal }) =>
        new Promise((resolve) => {
          signal!.addEventListener("abort", () => resolve({ response: 0 }));
        }),
    );
  }

  it("切替の10秒を過ぎても、遅い返事から保存して通常の close で閉じる", async () => {
    vi.useFakeTimers();
    const label = "panel-switch-late";
    openPanelWindow(label, {});
    const win = FakeBrowserWindow.instances.at(-1)!;
    const sender = win.webContents;
    const event = { sender, senderFrame: sender.mainFrame };
    try {
      ipcMain.emit(IPC.closeHandlerChanged, event, 1);
      holdUntilAbort();
      const result = panelWindowControl.close(label, 10000);
      await vi.advanceTimersByTimeAsync(10000);
      await expect(result).resolves.toBe(false);
      const { requestId } = sender.send.mock.calls[0][1];
      for (const phase of ["request", "continue"]) {
        ipcMain.emit(IPC.closeReply, event, { requestId, phase, veto: false });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(win.destroyed).toBe(false);
      finish(win, requestId);
      expect(win.destroyed).toBe(true);
      expect(win.destroy).not.toHaveBeenCalled();
      expect(hasPanelWindow(label)).toBe(false);
    } finally {
      if (!win.destroyed) win.destroy();
      vi.useRealTimers();
    }
  });

  it("保存失敗で control が来なくても、探りの返事で確認を消し失敗画面を塞がない", async () => {
    openPanelWindow("panel-save-dialog", {});
    const win = FakeBrowserWindow.instances.at(-1)!;
    const handler = vi.fn(() => false);
    await connectPreload(win, handler);
    vi.useFakeTimers();
    try {
      win.close();
      const sender = win.webContents;
      const { requestId } = sender.send.mock.calls[0][1];
      sender.send.mockImplementationOnce(() => {});
      holdUntilAbort();
      win.emit("unresponsive");
      win.emit("unresponsive");
      expect(showMessageBox).toHaveBeenCalledOnce();
      expectDialog("resumable");
      expect(sender.send).toHaveBeenCalledTimes(3);
      expect(sender.send).toHaveBeenLastCalledWith(IPC.closeRequested, {
        requestId,
        phase: "continue",
      });
      expect(vi.getTimerCount()).toBe(0);
      ipcRenderer.emit(IPC.closeRequested, {}, sender.send.mock.calls[2][1]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(showMessageBox.mock.calls[0][1].signal!.aborted).toBe(true);
      expect(showMessageBox).toHaveBeenCalledOnce();
      expect(handler).toHaveBeenCalledTimes(2);
      expect(win.destroyed).toBe(false);
      // 失敗画面で再試行し、保存が済んだ場合。
      finish(win, requestId);
      expect(win.destroyed).toBe(true);
      expect(win.destroy).not.toHaveBeenCalled();
    } finally {
      if (!win.destroyed) win.destroy();
      vi.useRealTimers();
    }
  });

  it("発行後の確認では保存の案内を出さず、待つを選べる", async () => {
    vi.useFakeTimers();
    const { win } = pendingPanel("panel-issued-dialog");
    try {
      win.close.mockImplementationOnce(() =>
        win.emit("close", { preventDefault: vi.fn() }),
      );
      approve(win);
      win.emit("unresponsive");
      win.close();
      await vi.advanceTimersByTimeAsync(1500);
      expectDialog("issued");
      expect(win.destroyed).toBe(false);
    } finally {
      win.destroy();
      vi.useRealTimers();
    }
  });

  it.each([
    "did-navigate",
    "render-process-gone",
    "will-prevent-unload",
    "close の拒否",
  ])("閉じる途中の %s を listener に伝える", (reason) => {
    const cancelled = vi.fn();
    setWindowCloseCancelledListener(cancelled);
    const { win } = pendingPanel("panel-cancel");
    try {
      expect(cancelled).not.toHaveBeenCalled();
      if (reason === "close の拒否") {
        win.on("close", (e) => (e as Electron.Event).preventDefault());
        approve(win);
      } else win.web(reason);
      expect(win.isDestroyed()).toBe(false);
      expect(cancelled).toHaveBeenCalledOnce();
    } finally {
      win.destroy();
    }
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it.each(["close", "discard", "force"])(
    "%s で閉じた窓は取消しを通知しない",
    async (action) => {
      const cancelled = vi.fn();
      setWindowCloseCancelledListener(cancelled);
      const { win, event, reply } = pendingPanel("panel-issued");
      if (action === "force") {
        showMessageBox.mockResolvedValueOnce({ response: 1 });
        win.emit("unresponsive");
        await new Promise<void>((resolve) => setImmediate(resolve));
      } else {
        ipcMain.emit(IPC.closeReply, event, reply);
        ipcMain.emit(IPC.closeReply, event, { ...reply, phase: "continue" });
        finish(win, reply.requestId, action === "discard");
      }
      expect(win.isDestroyed()).toBe(true);
      expect(cancelled).not.toHaveBeenCalled();
    },
  );

  it.each([
    "crashed",
    "初回遷移前",
    "読込失敗",
    "loading",
    "navigating",
    "detached",
    "destroyed",
    "主枠例外",
  ])(
    "%s: 文書に要求できなくても、待つ→新しい操作の明示確認だけで本人を閉じる",
    async (kind) => {
      vi.useFakeTimers();
      FakeBrowserWindow.delayNavigation =
        kind === "初回遷移前" || kind === "読込失敗";
      const win = createMainWindow() as unknown as FakeBrowserWindow;
      FakeBrowserWindow.delayNavigation = false;
      const sender = win.webContents;
      try {
        if (kind === "crashed")
          win.web("render-process-gone", {}, { reason: "crashed" });
        if (kind === "読込失敗")
          win.web("did-fail-load", {}, -6, "failed", "", true);
        if (kind === "loading") sender.isLoadingMainFrame.mockReturnValue(true);
        if (kind === "navigating")
          win.web("did-start-navigation", { isMainFrame: true });
        if (kind === "detached") sender.mainFrame.detached = true;
        if (kind === "destroyed") {
          sender.isDestroyed = () => true;
          win.web("destroyed");
        }
        if (kind === "主枠例外")
          Object.defineProperty(sender, "mainFrame", {
            get: () => {
              throw Error();
            },
          });
        showMessageBox.mockClear();
        win.close();
        win.close();
        await vi.advanceTimersByTimeAsync(1499);
        expect(showMessageBox).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(8501);
        expect(showMessageBox).toHaveBeenCalledOnce();
        expectDialog("cancelable");
        expect(win.destroyed).toBe(false);
        showMessageBox.mockResolvedValueOnce({ response: 1 });
        win.close();
        await vi.advanceTimersByTimeAsync(1500);
        expect(win.destroy).toHaveBeenCalledOnce();
        expect(win.destroyed).toBe(true);
        expect(sender.send).not.toHaveBeenCalled();
      } finally {
        if (!win.destroyed) win.destroy();
        vi.useRealTimers();
      }
    },
  );

  it("遷移が失敗した窓では did-stop-loading を復旧と誤認しない", async () => {
    vi.useFakeTimers();
    openPanelWindow("panel-failed", {});
    const win = FakeBrowserWindow.instances.at(-1)!;
    try {
      showMessageBox.mockClear();
      win.web("did-start-navigation", { isMainFrame: true });
      win.web("did-fail-load", {}, -6, "failed", "", true);
      win.close();
      win.web("did-stop-loading");
      await vi.advanceTimersByTimeAsync(1500);
      expect(showMessageBox).toHaveBeenCalledOnce();
      expect(win.destroyed).toBe(false);
      win.web("did-navigate");
      await connectPreload(win, () => false);
      win.close();
      finish(win, win.webContents.send.mock.calls.at(-1)![1].requestId);
      expect(win.destroyed).toBe(true);
    } finally {
      if (!win.destroyed) win.destroy();
      vi.useRealTimers();
    }
  });

  it.each(["did-navigate", "did-stop-loading"])(
    "%s で読込が戻れば確認を撤回し、遅い回答を使わない",
    async (event) => {
      vi.useFakeTimers();
      const win = createMainWindow() as unknown as FakeBrowserWindow;
      try {
        showMessageBox.mockClear();
        win.web("did-start-navigation", { isMainFrame: true });
        win.close();
        win.web(event);
        await vi.advanceTimersByTimeAsync(1600);
        expect(showMessageBox).not.toHaveBeenCalled();
        win.web("did-start-navigation", { isMainFrame: true });
        let answer!: (result: { response: number }) => void;
        showMessageBox.mockImplementationOnce(
          () =>
            new Promise((done) => {
              answer = done;
            }),
        );
        win.close();
        await vi.advanceTimersByTimeAsync(1500);
        expect(showMessageBox).toHaveBeenCalledOnce();
        const [, options] = showMessageBox.mock.calls[0];
        win.web(event);
        expect(options.signal!.aborted).toBe(true);
        answer({ response: 1 });
        await Promise.resolve();
        expect(win.destroyed).toBe(false);
      } finally {
        win.destroy();
        vi.useRealTimers();
      }
    },
  );

  it("同名再開後に旧本体の確認が届いても新しい本体・別窓へ終了を渡さない", async () => {
    vi.useFakeTimers();
    const old = createMainWindow() as unknown as FakeBrowserWindow;
    old.web("render-process-gone");
    let answer!: (result: { response: number }) => void;
    showMessageBox.mockImplementationOnce(
      () =>
        new Promise((done) => {
          answer = done;
        }),
    );
    old.close();
    await vi.advanceTimersByTimeAsync(1500);
    old.destroyed = true;
    const next = createMainWindow() as unknown as FakeBrowserWindow;
    openPanelWindow("panel-reopened", {});
    const child = FakeBrowserWindow.instances.at(-1)!;
    try {
      answer({ response: 1 });
      await Promise.resolve();
      old.emit("closed");
      expect(old.destroy).not.toHaveBeenCalled();
      expect(next.destroyed).toBe(false);
      expect(child.close).not.toHaveBeenCalled();
    } finally {
      child.destroy();
      next.destroy();
      vi.useRealTimers();
    }
  });

  it("通過した close の同期拒否なら本人へ取消を返す", () => {
    const { win, event, reply } = pendingPanel("panel-veto");
    win.on("close", (e) => (e as Electron.Event).preventDefault());
    approve(win);
    expect(win.destroyed).toBe(false);
    expect(event.sender.send).toHaveBeenLastCalledWith(IPC.closeRequested, {
      requestId: reply.requestId,
      phase: "cancel",
    });
    win.destroy();
  });

  it.each(["main", "panel"])(
    "%s: 未登録・1.5 秒・保存保留では再発行しない",
    async (label) => {
      vi.useFakeTimers();
      try {
        const win =
          label === "main"
            ? (createMainWindow() as unknown as FakeBrowserWindow)
            : (openPanelWindow("panel-slow", {}),
              FakeBrowserWindow.instances.at(-1)!);
        win.close();
        await vi.advanceTimersByTimeAsync(1501);
        expect(win.destroyed).toBe(false);
        const sender = win.webContents;
        const event = { sender, senderFrame: sender.mainFrame };
        ipcMain.emit(IPC.closeHandlerChanged, event, 1);
        win.close();
        await vi.advanceTimersByTimeAsync(1501);
        expect(win.close).toHaveBeenCalledTimes(2);
        showMessageBox.mockClear();
        const waited =
          label === "main"
            ? win.close()
            : panelWindowControl.close("panel-slow", 10000);
        const requestId = sender.send.mock.calls.at(-1)![1].requestId;
        for (const phase of ["request", "continue"])
          ipcMain.emit(IPC.closeReply, event, {
            requestId,
            phase,
            veto: false,
          });
        sender.send.mockImplementation((channel, message) => {
          if (channel === IPC.closeRequested && message.phase === "continue")
            ipcMain.emit(IPC.closeReply, event, { ...message, veto: false });
        });
        await vi.advanceTimersByTimeAsync(11000);
        if (label !== "main") expect(await waited).toBe(false);
        expect(showMessageBox).not.toHaveBeenCalled();
        expect(win.destroyed).toBe(false);
        finish(win, requestId);
        expect(win.destroyed).toBe(true);
        expect(win.destroy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "will-navigate",
    "did-start-navigation",
    "will-prevent-unload",
    "交替",
    "解除",
    "なし",
  ])("最終応答と %s の順で本人の破棄だけを決める", (order) => {
    const { win, event, reply } = pendingPanel(
      `panel-nav-${nextWebContentsId}`,
    );
    const { requestId } = reply;
    for (const phase of ["request", "continue"])
      ipcMain.emit(IPC.closeReply, event, { requestId, phase, veto: false });
    const control = { requestId, phase: "continue", discard: true } as const;
    expect(
      resumeWindowClose(
        event as unknown as Electron.IpcMainInvokeEvent,
        control,
      ),
    ).toBe(true);
    const final = { requestId, phase: "final", discard: true, veto: false };
    ipcMain.emit(IPC.closeReply, event, { ...final, discard: false });
    expect(win.destroy).not.toHaveBeenCalled();
    const preventDefault = vi.fn();
    if (order === "交替") win.web("did-navigate");
    else if (order === "解除") ipcMain.emit(IPC.closeHandlerChanged, event, 0);
    else if (order !== "なし")
      win.web(order, {
        isMainFrame: true,
        isSameDocument: false,
        preventDefault,
      });
    expect(preventDefault).toHaveBeenCalledTimes(
      order === "will-navigate" ? 1 : 0,
    );
    ipcMain.emit(IPC.closeReply, event, final);
    ipcMain.emit(IPC.closeReply, event, final);
    expect(win.destroy).toHaveBeenCalledTimes(order === "なし" ? 1 : 0);
    expect(win.close).toHaveBeenCalledOnce();
    if (order !== "なし") win.destroy();
  });

  it("番号つき再要求の形・送り元と一回性を検査。子枠と同一文書の移動は妨げない", () => {
    const { win, event, reply } = pendingPanel("panel-shape");
    const source = event as unknown as Electron.IpcMainInvokeEvent;
    const control = {
      requestId: reply.requestId,
      phase: "continue",
      discard: false,
    };
    expect(resumeWindowClose(source, control)).toBe(false);
    for (const phase of ["request", "continue"])
      ipcMain.emit(IPC.closeReply, event, { ...reply, phase });
    for (const invalid of [
      null,
      {},
      [],
      { ...control, extra: 1 },
      { ...control, phase: "final" },
      { ...control, discard: 1 },
      { ...control, requestId: 0 },
      { ...control, requestId: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(resumeWindowClose(source, invalid)).toBe(false);
    expect(resumeWindowClose({ ...source, senderFrame: null }, control)).toBe(
      false,
    );
    win.web("did-start-navigation", {
      isMainFrame: false,
      isSameDocument: false,
    });
    win.web("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: true,
    });
    expect(resumeWindowClose(source, control)).toBe(true);
    expect(resumeWindowClose(source, { ...control, discard: true })).toBe(
      false,
    );
    ipcMain.emit(IPC.closeReply, event, {
      ...reply,
      phase: "final",
      discard: false,
    });
    expect(win.destroyed).toBe(true);
    expect(win.destroy).not.toHaveBeenCalled();
  });

  it("固まった本体のそれでも閉じる: IME は解除し、別窓へは新しい要求だけを送る", async () => {
    vi.useFakeTimers();
    try {
      const main = createMainWindow() as unknown as FakeBrowserWindow;
      openPanelWindow("panel-child", {});
      const child = FakeBrowserWindow.instances.at(-1)!;
      for (const { webContents: sender } of [main, child])
        ipcMain.emit(
          IPC.closeHandlerChanged,
          { sender, senderFrame: sender.mainFrame },
          1,
        );
      showMessageBox.mockResolvedValueOnce({ response: 1 });
      clearIme.mockClear();
      main.close();
      main.emit("unresponsive");
      await Promise.resolve();
      await Promise.resolve();
      expect(main.destroy).toHaveBeenCalledOnce();
      expect(clearIme).toHaveBeenCalledExactlyOnceWith(null, null, "auto");
      expect(child.destroyed).toBe(false);
      expect(child.webContents.send.mock.calls[0][1].requestId).not.toBe(
        main.webContents.send.mock.calls[0][1].requestId,
      );
      approve(child);
    } finally {
      vi.useRealTimers();
    }
  });

  function expectWaiting({
    win,
    event,
    reply,
  }: ReturnType<typeof pendingPanel>) {
    expect(win.isDestroyed()).toBe(false);
    expect(event.sender.send).toHaveBeenCalledExactlyOnceWith(
      IPC.closeRequested,
      { requestId: reply.requestId, phase: "request" },
    );
  }

  function approveWaiting({
    win,
    event,
    reply,
  }: ReturnType<typeof pendingPanel>) {
    ipcMain.emit(IPC.closeReply, event, reply);
    expect(event.sender.send).toHaveBeenCalledTimes(2);
    expect(event.sender.send).toHaveBeenLastCalledWith(IPC.closeRequested, {
      requestId: reply.requestId,
      phase: "continue",
    });
    ipcMain.emit(IPC.closeReply, event, { ...reply, phase: "continue" });
    finish(win, reply.requestId);
    expect(win.isDestroyed()).toBe(true);
  }

  it("不正な形・別番号・主文書以外の返事では待機を消費しない", () => {
    const panel = pendingPanel("panel-invalid");
    const { event, reply } = panel;
    const { requestId, phase } = reply;
    for (const payload of [
      null,
      [],
      {},
      { veto: false },
      { requestId, phase },
      { ...reply, veto: "false" },
      { ...reply, requestId: String(requestId) },
      { ...reply, requestId: requestId + 1 },
      { ...reply, phase: "unknown" },
      { ...reply, extra: true },
      { ...reply, phase: null, veto: true },
    ]) {
      ipcMain.emit(IPC.closeReply, event, payload);
      expectWaiting(panel);
    }
    ipcMain.emit(IPC.closeReply, event, reply, false);
    expectWaiting(panel);
    ipcMain.emit(IPC.closeReply, { ...event, senderFrame: null }, reply);
    expectWaiting(panel);
    ipcMain.emit(
      IPC.closeReply,
      { ...event, senderFrame: { detached: false } },
      reply,
    );
    expectWaiting(panel);
    event.senderFrame.detached = true;
    ipcMain.emit(IPC.closeReply, event, reply);
    expectWaiting(panel);
    event.senderFrame.detached = false;
    approveWaiting(panel);
  });

  it("同時に待つ別窓の番号ではどちらも閉じない", () => {
    const a = pendingPanel("panel-a");
    const b = pendingPanel("panel-b");
    ipcMain.emit(IPC.closeReply, b.event, a.reply);
    expectWaiting(a);
    expectWaiting(b);
    approveWaiting(a);
    approveWaiting(b);
  });

  it("同じ主フレームでも文書が交替したら旧要求への返事を捨て、期限が来ても閉じない", async () => {
    vi.useFakeTimers();
    try {
      const { win, event, reply } = pendingPanel("panel-navigate");
      await win.loadURL(win.loadedUrl!);
      ipcMain.emit(IPC.closeReply, event, reply);
      vi.advanceTimersByTime(1499);
      expect(win.isDestroyed()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(win.isDestroyed()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
