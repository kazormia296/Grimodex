/**
 * preload（sandbox:true / contextIsolation:true）— GrimodexBridge のフル API
 * （設計書 §5.4、Phase 2 S4。renderer 参照用の型は src/types/grimodex-bridge.d.ts）。
 *
 * - `invoke` は Envelope を**そのまま**返す。生文字列 reject への解封は
 *   src/lib/tauri.ts の electron 分岐（S5）が行う — Tauri のエラー文字列契約
 *   （§5.2）の保存のため、この層では触らない。
 * - ブリッジ native API（dialog / fs / …）は preload で Envelope を解封し、
 *   `Error(message)` の reject に変換する。
 * - イベントは `"grim:event"` 1 本に集約し、チャネル多重化は preload の
 *   Map で行う（§7.2）。listen / emit とも allowlist 外は拒否する。
 * - close veto（§6.4 手順 2）: `grim:close-requested` を受けたら登録済み
 *   ハンドラ（同期）を実行し、同じ番号・段階で `grim:close-reply` を返す。
 *   ハンドラ登録数は `grim:close-handler-changed` で main へ通知し、
 *   登録者の交替や例外では終了を拒否する。
 */
import { contextBridge, ipcRenderer } from "electron";

import {
  IPC,
  isAllowedEventChannel,
  isAllowedRendererEventChannel,
} from "../shared/ipcContract.js";
import type {
  CloseControl,
  CloseReply,
  CloseRequest,
  Envelope,
} from "../shared/ipcContract.js";

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.ok) return envelope.value;
  throw new Error(envelope.error);
}

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  return unwrap((await ipcRenderer.invoke(channel, ...args)) as Envelope<T>);
}

// ── イベント多重化（grim:event 1 本 → チャネル別リスナ） ──────────────────────

type EventCallback = (payload: unknown) => void;
const eventListeners = new Map<string, Set<EventCallback>>();

/**
 * §7.2: unlisten 呼び忘れ検出（dev のみ = ELECTRON_RENDERER_URL がある起動。
 * sandbox preload の process ポリフィルは env を持つ）。同一チャネルの
 * リスナ数が閾値を超えたら 1 回だけ warn し、閾値を下回れば再武装する。
 */
const LISTENER_LEAK_THRESHOLD = 32;
const leakWarnedChannels = new Set<string>();

function checkListenerLeak(channel: string, size: number): void {
  if (!process.env.ELECTRON_RENDERER_URL) return;
  if (size < LISTENER_LEAK_THRESHOLD) {
    leakWarnedChannels.delete(channel);
    return;
  }
  if (leakWarnedChannels.has(channel)) return;
  leakWarnedChannels.add(channel);
  console.warn(
    `[grimodex] possible event listener leak: "${channel}" has ${size} ` +
      "listeners (unlisten の呼び忘れを確認してください)",
  );
}

ipcRenderer.on(IPC.event, (_event, channel: unknown, payload: unknown) => {
  if (typeof channel !== "string") return;
  const set = eventListeners.get(channel);
  if (!set) return;
  for (const cb of [...set]) {
    try {
      cb(payload);
    } catch {
      // Renderer callbacks may throw document-derived values. Keep the
      // allowlisted channel for diagnosis, but never forward the thrown value
      // across this production console boundary.
      console.error(`[grimodex] event listener failed (${channel})`);
    }
  }
});

// ── close veto プロトコル（§6.4 手順 2） ─────────────────────────────────────

type CloseRequestedHandler = (request: CloseRequest) => boolean;
const closeHandlers = new Set<CloseRequestedHandler>();
let registration = 0;
let lastRequest = 0;
let expected: CloseRequest["phase"] | undefined;
let owner = -1;
let discardPending = false;

declare const window: {
  addEventListener(
    type: "beforeunload",
    listener: (event: { isTrusted: boolean }) => void,
    capture: true,
  ): void;
};

// renderer 起点の reload は main に遷移開始が来ないまま beforeunload に入れる。
// 最終返答が配送中でも、離脱の入口で同じ番号の取消を先に通知する。
if (typeof window !== "undefined")
  window.addEventListener(
    "beforeunload",
    (event) => {
      if (event.isTrusted && discardPending) {
        void call(IPC.windowControl, "close", {
          requestId: lastRequest,
          phase: "cancel",
        } satisfies CloseControl).catch(() => {});
      }
    },
    true,
  );

function notifyCloseHandlerCount(): void {
  registration++;
  ipcRenderer.send(IPC.closeHandlerChanged, closeHandlers.size);
}

ipcRenderer.on(IPC.closeRequested, (_event, request: CloseRequest) => {
  const { requestId, phase } = request;
  if (phase === "request" && requestId > lastRequest) {
    lastRequest = requestId;
    owner = registration;
    discardPending = false;
    expected = phase;
  }
  if (phase === "cancel" && requestId >= lastRequest) {
    lastRequest = requestId;
    discardPending = false;
    expected = undefined;
  }
  // 保存中の再照会。最初の続行と同じ登録なら、静止を二重に開始せず応答する。
  if (
    phase === "continue" &&
    lastRequest === requestId &&
    expected === "final"
  ) {
    ipcRenderer.send(IPC.closeReply, {
      ...request,
      veto: owner !== registration || !closeHandlers.size,
    } satisfies CloseReply);
    return;
  }
  // 取消は要求より先にも届く。現文書の担当全員が同じ配送中に応じたかを見る。
  const deliveryOwner = phase === "cancel" ? registration : owner;
  const valid =
    phase === "cancel" ||
    (lastRequest === requestId && expected === phase && owner === registration);
  if (valid && request.phase === "final") discardPending = request.discard;
  let veto = !valid || !closeHandlers.size;
  if (valid && phase !== "cancel")
    expected =
      phase === "request"
        ? "continue"
        : phase === "continue"
          ? "final"
          : undefined;
  for (const cb of valid ? [...closeHandlers] : []) {
    try {
      if (cb(request) !== false) veto = true;
    } catch {
      veto = true;
      // Error.message / cause can contain document text or local paths. The
      // preload boundary reports only a fixed operation/outcome label.
      console.error("[grimodex] close-requested handler failed");
    }
  }
  if (deliveryOwner !== registration) veto = true;
  ipcRenderer.send(IPC.closeReply, { ...request, veto } satisfies CloseReply);
});

// ── resize / maximize 通知（main 側の win.on 配線は S6） ─────────────────────

const resizeHandlers = new Set<() => void>();

ipcRenderer.on(IPC.windowResized, () => {
  for (const cb of [...resizeHandlers]) {
    try {
      cb();
    } catch {
      console.error("[grimodex] resize handler failed");
    }
  }
});

// ── GrimodexBridge（§5.4 契約） ──────────────────────────────────────────────

function assertAllowedListenChannel(channel: string): void {
  if (!isAllowedEventChannel(channel)) {
    throw new Error(`EVENT_CHANNEL_NOT_ALLOWED: ${channel}`);
  }
}

function assertAllowedRendererEventChannel(channel: string): void {
  if (!isAllowedRendererEventChannel(channel)) {
    throw new Error(`EVENT_CHANNEL_NOT_ALLOWED: ${channel}`);
  }
}

const runtimePerformanceOwnerToken =
  process.env.GRIMODEX_RUNTIME_PERFORMANCE_OWNER_TOKEN;
const runtimePerformanceCapability =
  typeof runtimePerformanceOwnerToken === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    runtimePerformanceOwnerToken,
  )
    ? Object.freeze({ ownerToken: runtimePerformanceOwnerToken })
    : null;

const bridge = {
  shell: "electron" as const,
  ...(runtimePerformanceCapability
    ? { runtimePerformance: runtimePerformanceCapability }
    : {}),

  invoke(cmd: string, args?: Record<string, unknown>): Promise<Envelope> {
    return ipcRenderer.invoke(IPC.invoke, cmd, args) as Promise<Envelope>;
  },

  /** 同期 unlisten 返し（wrapper 側で Promise 化 — §5.4）。 */
  listen(channel: string, cb: (payload: unknown) => void): () => void {
    assertAllowedListenChannel(channel);
    let set = eventListeners.get(channel);
    if (!set) {
      set = new Set();
      eventListeners.set(channel, set);
    }
    set.add(cb);
    checkListenerLeak(channel, set.size);
    return () => {
      const current = eventListeners.get(channel);
      if (!current) return;
      current.delete(cb);
      if (current.size === 0) eventListeners.delete(channel);
    };
  },

  /** 全窓配信 + 自己配信（Tauri v2 emit 契約）。main が allowlist を再検証する。 */
  emit(channel: string, payload?: unknown): Promise<void> {
    assertAllowedRendererEventChannel(channel);
    ipcRenderer.send(IPC.emit, channel, payload);
    return Promise.resolve();
  },

  windowControls: {
    minimize: (): Promise<void> => call(IPC.windowControl, "minimize"),
    toggleMaximize: (): Promise<void> =>
      call(IPC.windowControl, "toggleMaximize"),
    close(control?: CloseControl): Promise<void> {
      // 取消が main に届かなくても、保存待ちの次の照会には続行を返さない。
      if (control?.phase === "cancel" && control.requestId === lastRequest)
        expected = undefined;
      return control === undefined
        ? call(IPC.windowControl, "close")
        : call(IPC.windowControl, "close", control);
    },
    isMaximized: (): Promise<boolean> => call(IPC.windowControl, "isMaximized"),
    toggleFullscreen: (): Promise<boolean> =>
      call(IPC.windowControl, "toggleFullscreen"),
    isFullscreen: (): Promise<boolean> =>
      call(IPC.windowControl, "isFullscreen"),
    onResized(cb: () => void): () => void {
      resizeHandlers.add(cb);
      return () => {
        resizeHandlers.delete(cb);
      };
    },
    /** cb が true を返したら veto（閉じない）。 */
    onCloseRequested(cb: CloseRequestedHandler): () => void {
      closeHandlers.add(cb);
      notifyCloseHandlerCount();
      return () => {
        if (closeHandlers.delete(cb)) notifyCloseHandlerCount();
      };
    },
  },

  dialog: {
    openFolder: (): Promise<string | null> => call(IPC.dialogOpenFolder),
    openFile: (filter: {
      name: string;
      extensions: string[];
    }): Promise<string | null> => call(IPC.dialogOpenFile, filter),
    openWebEditorHandoff: (): Promise<{
      name: string;
      content: string;
    } | null> => call(IPC.dialogOpenWebEditorHandoff),
  },

  fs: {
    readTextFile: (path: string): Promise<string> =>
      call(IPC.fsReadTextFile, path),
    readDir: (
      path: string,
    ): Promise<
      {
        name: string;
        isDirectory: boolean;
        isFile: boolean;
        isSymlink: boolean;
      }[]
    > => call(IPC.fsReadDir, path),
  },

  openExternal: (url: string): Promise<void> => call(IPC.openExternal, url),

  getVersion: (): Promise<string> => call(IPC.getVersion),

  getWebGl2GpuBlocked: (): Promise<boolean> => call(IPC.getWebGl2GpuBlocked),

  setZoomFactor: (factor: number): Promise<void> =>
    call(IPC.setZoomFactor, factor),

  panelWindow: {
    // 実体は main の windows.ts（§6.5 — label 検証 + URL は main が組み立て）。
    open: (
      label: string,
      opts: { width: number; height: number; title: string },
    ): Promise<void> => call(IPC.panelOpen, label, opts),
    focusByLabel: (label: string): Promise<boolean> =>
      call(IPC.panelFocus, label),
    existsByLabel: (label: string): Promise<boolean> =>
      call(IPC.panelExists, label),
  },
};

contextBridge.exposeInMainWorld("grimodex", bridge);
