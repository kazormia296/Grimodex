/**
 * EventBus の単体テスト（設計書 §7.1 / §8 S7 — allowlist 拒否 / 全窓
 * broadcast / 自己配信、napi TSFn 配線の検証。vitest node 環境 +
 * electron モジュールモック）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  IPC,
  isAllowedBackendEventChannel,
  isAllowedRendererEventChannel,
} from "../shared/ipcContract.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";

// ── electron モック ──────────────────────────────────────────────────────────

type EmitHandler = (event: unknown, channel: unknown, payload: unknown) => void;

const ipcMainHandlers = new Map<string, EmitHandler>();

interface FakeWindow {
  destroyed: boolean;
  isDestroyed(): boolean;
  webContents: { id: number; send: ReturnType<typeof vi.fn> };
}

const allWindows: FakeWindow[] = [];

function makeWindow(id: number): FakeWindow {
  return {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    webContents: { id, send: vi.fn() },
  };
}

vi.mock("electron", () => ({
  ipcMain: {
    on: (channel: string, fn: EmitHandler) => {
      ipcMainHandlers.set(channel, fn);
    },
  },
  BrowserWindow: {
    getAllWindows: () => allWindows,
  },
}));

const {
  broadcastBackendEvent,
  broadcastEvent,
  broadcastMainEvent,
  registerEventBus,
  sendAiStreamTerminalToWindow,
  sendBackendEventToWindow,
  sendMainEventToWindow,
  sendMastraAgentWriteCompletedToWindow,
  setBackendEventEgressGate,
} = await import("./events.js");
const { createMastraAgentTurnProgressSender } =
  await import("./mastraAgentTurnEvents.js");
const PROGRESS_TURN_ID = "8f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a";
const STOPPED_PROGRESS = { kind: "stopped", reason: "user-stop" } as const;

function makeBackend(): NapiBackendLike & {
  capturedCallback: ((...args: unknown[]) => unknown) | null;
} {
  const backend = {
    capturedCallback: null as ((...args: unknown[]) => unknown) | null,
    dbExecute: vi.fn(),
    dbExecuteBatch: vi.fn(),
    openWorkspace: vi.fn(),
    validateWorkspacePath: vi.fn(),
    getGlobalSettings: vi.fn(),
    saveGlobalSettings: vi.fn(),
    timelapseAppendBatch: vi.fn(),
    onEvent(callback: (...args: unknown[]) => unknown) {
      backend.capturedCallback = callback;
    },
  };
  return backend as typeof backend & NapiBackendLike;
}

function emitFromRenderer(
  senderWin: FakeWindow,
  channel: unknown,
  payload: unknown,
): void {
  const handler = ipcMainHandlers.get(IPC.emit);
  if (!handler) throw new Error("grim:emit handler not registered");
  handler({ sender: senderWin.webContents }, channel, payload);
}

beforeEach(() => {
  ipcMainHandlers.clear();
  allWindows.length = 0;
  vi.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// broadcastEvent
// ─────────────────────────────────────────────────────────────────────────────

describe("broadcastEvent", () => {
  it("全窓の webContents へ grim:event 1 本で配信する", () => {
    const w1 = makeWindow(1);
    const w2 = makeWindow(2);
    allWindows.push(w1, w2);

    broadcastEvent("codex:data-changed", { projectId: "p1" });

    for (const w of [w1, w2]) {
      expect(w.webContents.send).toHaveBeenCalledExactlyOnceWith(
        IPC.event,
        "codex:data-changed",
        { projectId: "p1" },
      );
    }
  });

  it("破棄済みの窓はスキップする", () => {
    const alive = makeWindow(1);
    const dead = makeWindow(2);
    dead.destroyed = true;
    allWindows.push(alive, dead);

    broadcastEvent("codex:lock-event", { kind: "release" });

    expect(alive.webContents.send).toHaveBeenCalledTimes(1);
    expect(dead.webContents.send).not.toHaveBeenCalled();
  });

  it("1 つの窓の送信の失敗で残りの窓への配信を止めない（DA-2 L-4）", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = makeWindow(1);
    const failing = makeWindow(2);
    const destroyedCheckFails = makeWindow(3);
    const last = makeWindow(4);
    failing.webContents.send.mockImplementation(() => {
      throw new Error("Object has been destroyed");
    });
    destroyedCheckFails.isDestroyed = () => {
      throw new Error("Object has been destroyed");
    };
    allWindows.push(first, failing, destroyedCheckFails, last);

    expect(() =>
      broadcastMainEvent("profile-egress:state", { state: "activating" }),
    ).not.toThrow();

    for (const win of [first, last]) {
      expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(
        IPC.event,
        "profile-egress:state",
        { state: "activating" },
      );
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// renderer 発 emit（grim:emit → allowlist 検証 → 全窓 broadcast）
// ─────────────────────────────────────────────────────────────────────────────

describe("registerEventBus: renderer 発 emit", () => {
  it("allowlist 内チャネルは送信元窓を含む全窓へ配信する（Tauri v2 の自己配信契約）", () => {
    registerEventBus(null);
    const sender = makeWindow(1);
    const other = makeWindow(2);
    allWindows.push(sender, other);

    emitFromRenderer(sender, "codex:data-changed", { projectId: "p1" });

    // 自己配信: 送信元の窓にも届く（codexWindowSync のロック収束が依存）
    expect(sender.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "codex:data-changed",
      { projectId: "p1" },
    );
    expect(other.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "codex:data-changed",
      { projectId: "p1" },
    );
  });

  it("allowlist 外チャネルは warn して破棄する（どの窓にも届かない）", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerEventBus(null);
    const w = makeWindow(1);
    allWindows.push(w);

    emitFromRenderer(w, "evil:injected", { x: 1 });

    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("evil:injected"));
  });

  it.each([
    "chat:stream-done",
    "license:state_changed",
    "backend:ready",
    "updater:download-progress",
  ])("renderer は backend/main event %s を emit できない", (channel) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerEventBus(null);
    const w = makeWindow(1);
    allWindows.push(w);

    emitFromRenderer(w, channel, { fake: true });

    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(channel));
  });

  it("channel が文字列でない場合も破棄する", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    registerEventBus(null);
    const w = makeWindow(1);
    allWindows.push(w);

    emitFromRenderer(w, { channel: "codex:data-changed" }, {});

    expect(w.webContents.send).not.toHaveBeenCalled();
  });

  it("backend=null でも renderer 発バスは生きる", () => {
    expect(() => registerEventBus(null)).not.toThrow();
    expect(ipcMainHandlers.has(IPC.emit)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// napi TSFn 配線（backend.onEvent → broadcast）
// ─────────────────────────────────────────────────────────────────────────────

describe("registerEventBus: napi TSFn 配線", () => {
  it("onEvent を 1 回登録し、JSON 文字列 payload を parse して全窓へ配信する", () => {
    const backend = makeBackend();
    registerEventBus(backend);
    const w1 = makeWindow(1);
    const w2 = makeWindow(2);
    allWindows.push(w1, w2);

    expect(backend.capturedCallback).not.toBeNull();
    backend.capturedCallback?.("workspace:opened", '{"path":"/tmp/ws"}');

    for (const w of [w1, w2]) {
      expect(w.webContents.send).toHaveBeenCalledExactlyOnceWith(
        IPC.event,
        "workspace:opened",
        { path: "/tmp/ws" },
      );
    }
  });

  it("D2a gate rejects restricted backend events before renderer broadcast", () => {
    const backend = makeBackend();
    const gate = {
      allowsBackendEvent: vi.fn(
        (channel: string) => channel === "workspace:opened",
      ),
    };
    registerEventBus(backend, undefined, gate as never);
    const win = makeWindow(1);
    allWindows.push(win);

    backend.capturedCallback?.("chat:stream-done", "{}");
    expect(win.webContents.send).not.toHaveBeenCalled();
    backend.capturedCallback?.("workspace:opened", '{"path":"/tmp/ws"}');
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "workspace:opened",
      { path: "/tmp/ws" },
    );
  });

  it("回が所有する逐次通知は observer のみに渡し、遅着分も全窓に配らない", () => {
    const backend = makeBackend();
    const observer = vi.fn();
    const win = makeWindow(1);
    allWindows.push(win);
    registerEventBus(backend, observer);
    for (const kind of ["chunk", "done", "error"]) {
      backend.capturedCallback?.(
        `chat:stream-${kind}`,
        '{"streamId":"mastra-chat:one"}',
      );
    }
    expect(observer).toHaveBeenCalledTimes(3);
    expect(win.webContents.send).not.toHaveBeenCalled();
    backend.capturedCallback?.("chat:stream-chunk", '{"streamId":"ordinary"}');
    expect(win.webContents.send).toHaveBeenCalledOnce();
  });

  it("workspace observer を broadcast より先に通知する", () => {
    const backend = makeBackend();
    const order: string[] = [];
    const observer = vi.fn(() => order.push("observer"));
    registerEventBus(backend, observer);
    const win = makeWindow(1);
    win.webContents.send.mockImplementation(() => {
      order.push("broadcast");
    });
    allWindows.push(win);

    backend.capturedCallback?.("workspace:opened", '{"path":"/tmp/ws"}');

    expect(observer).toHaveBeenCalledWith("workspace:opened", {
      path: "/tmp/ws",
    });
    expect(order).toEqual(["observer", "broadcast"]);
  });

  it("trusted narrative epoch wake is observer-only and never reaches BrowserWindow", () => {
    const backend = makeBackend();
    const observer = vi.fn();
    const win = makeWindow(1);
    allWindows.push(win);
    registerEventBus(backend, observer);

    backend.capturedCallback?.(
      "narrative-maintenance:epoch-rotated",
      '{"projectId":"project-1"}',
    );

    expect(observer).toHaveBeenCalledWith(
      "narrative-maintenance:epoch-rotated",
      { projectId: "project-1" },
    );
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it("DR-PUBG-5-14: Graph Index demand is observer-only, never reaches a BrowserWindow and is not a renderer channel", () => {
    const backend = makeBackend();
    const observer = vi.fn();
    const win = makeWindow(1);
    allWindows.push(win);
    registerEventBus(backend, observer);

    backend.capturedCallback?.(
      "narrative-maintenance:graph-index-demand",
      '{"projectId":"project-1"}',
    );

    expect(observer).toHaveBeenCalledWith(
      "narrative-maintenance:graph-index-demand",
      { projectId: "project-1" },
    );
    expect(win.webContents.send).not.toHaveBeenCalled();
    // The renderer cannot raise it either: the renderer bus allowlist has no such channel.
    for (const channel of [
      "narrative-maintenance:graph-index-demand",
      "narrative-maintenance:epoch-rotated",
    ]) {
      expect(isAllowedRendererEventChannel(channel)).toBe(false);
      expect(isAllowedBackendEventChannel(channel)).toBe(false);
    }
  });

  it("DR-PUBG-5-18: a validated workspace lifecycle view reaches the observer (the maintenance coordinator ends old demands by it); an invalid one does not", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = makeBackend();
    const observer = vi.fn();
    registerEventBus(backend, observer);
    const view = {
      schemaVersion: 1,
      revision: 900_001,
      status: "ready",
      bindingToken: "token-dr-pubg-5-18",
      activation: "ready",
    };
    backend.capturedCallback?.(
      "workspace:lifecycle-state",
      JSON.stringify(view),
    );
    expect(observer).toHaveBeenCalledExactlyOnceWith(
      "workspace:lifecycle-state",
      view,
    );
    backend.capturedCallback?.(
      "workspace:lifecycle-state",
      JSON.stringify({ ...view, revision: 900_002, activation: "none" }),
    );
    expect(observer).toHaveBeenCalledOnce();
  });

  it("napi 発でも allowlist 外チャネルは warn して破棄する（Phase 3 の更新漏れ検出）", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = makeBackend();
    registerEventBus(backend);
    const w = makeWindow(1);
    allWindows.push(w);

    backend.capturedCallback?.("phase3:not-yet-listed", "{}");

    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("phase3:not-yet-listed"),
    );
  });

  it.each(["codex:data-changed", "updater:download-progress"])(
    "napi 発では renderer/main event %s を配信しない",
    (channel) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const backend = makeBackend();
      registerEventBus(backend);
      const w = makeWindow(1);
      allWindows.push(w);

      backend.capturedCallback?.(channel, "{}");

      expect(w.webContents.send).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(channel));
    },
  );

  it("JSON でない payload は warn しつつ生のまま配信する（ベストエフォート契約）", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = makeBackend();
    registerEventBus(backend);
    const w = makeWindow(1);
    allWindows.push(w);

    backend.capturedCallback?.("backend:ready", "not-json");

    expect(w.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "backend:ready",
      "not-json",
    );
    expect(warn).toHaveBeenCalled();
  });
});

describe("trusted event broadcast", () => {
  it("backend event は backend allowlist のみ配信する", () => {
    const w = makeWindow(1);
    allWindows.push(w);

    broadcastBackendEvent("chat:stream-done", { messageId: "m1" });
    broadcastBackendEvent("updater:download-progress", { downloaded: 1 });

    expect(w.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "chat:stream-done",
      { messageId: "m1" },
    );
  });

  it("main event は main allowlist のみ配信する", () => {
    const w = makeWindow(1);
    allWindows.push(w);

    broadcastMainEvent("updater:download-progress", { downloaded: 1 });
    broadcastMainEvent("backend:ready", { fake: true });
    broadcastMainEvent("mastra:agent-write-completed", {
      targetId: "entry-1",
      undoId: "undo-1",
    });

    expect(w.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "updater:download-progress",
      { downloaded: 1 },
    );
  });

  it("Mastra write completion は本文を拒否し、開始窓だけに送る", () => {
    const owner = makeWindow(31);
    const other = makeWindow(32);
    allWindows.push(owner, other);

    expect(
      sendMastraAgentWriteCompletedToWindow(31, {
        targetId: "entry-1",
        undoId: "undo-1",
        content: "private body",
      }),
    ).toBe(false);
    expect(
      sendMastraAgentWriteCompletedToWindow(31, {
        targetId: "entry-1",
        undoId: "undo-1",
      }),
    ).toBe(true);
    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "mastra:agent-write-completed",
      { targetId: "entry-1", undoId: "undo-1" },
    );
    expect(other.webContents.send).not.toHaveBeenCalled();
  });

  it("targeted main event は指定した main window だけへ配信する", () => {
    const main = makeWindow(21);
    const detachedPanel = makeWindow(22);
    allWindows.push(main, detachedPanel);

    expect(
      sendMainEventToWindow(21, "web-editor-handoff:requested", {
        kind: "web-editor-handoff",
      }),
    ).toBe(true);

    expect(main.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "web-editor-handoff:requested",
      { kind: "web-editor-handoff" },
    );
    expect(detachedPanel.webContents.send).not.toHaveBeenCalled();
  });

  it("targeted main event は main allowlist 外を配信しない", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const main = makeWindow(21);
    allWindows.push(main);

    expect(sendMainEventToWindow(21, "backend:ready", { fake: true })).toBe(
      false,
    );

    expect(main.webContents.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("backend:ready"));
  });

  it("authority-bearing backend event は指定した窓だけへ配信する", () => {
    const owner = makeWindow(11);
    const other = makeWindow(12);
    allWindows.push(owner, other);

    sendBackendEventToWindow(11, "codex-app:event", { requestId: 7 });

    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "codex-app:event",
      { requestId: 7 },
    );
    expect(other.webContents.send).not.toHaveBeenCalled();
  });

  it("対象窓が破棄済みなら authority-bearing event を配信しない", () => {
    const owner = makeWindow(11);
    owner.destroyed = true;
    allWindows.push(owner);

    sendBackendEventToWindow(11, "codex-app:event", { requestId: 7 });

    expect(owner.webContents.send).not.toHaveBeenCalled();
  });

  it("targeted send と renderer destruction の競合を main へ伝播させない", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = makeWindow(11);
    owner.webContents.send.mockImplementation(() => {
      throw new Error("renderer gone");
    });
    allWindows.push(owner);

    expect(() =>
      sendBackendEventToWindow(11, "codex-app:event", { requestId: 7 }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("renderer gone"));
  });
});

describe("DA-2 profile egress events (DR-DA2-9, DR-DA2-18)", () => {
  const closedGate = {
    allowsBackendEvent: () => false,
  } as unknown as Parameters<typeof setBackendEventEgressGate>[0];

  it("the state event is a main event: it reaches every window even while the gate drops backend events", () => {
    const a = makeWindow(1);
    const b = makeWindow(2);
    allWindows.push(a, b);
    setBackendEventEgressGate(closedGate);
    try {
      broadcastMainEvent("profile-egress:state", { state: "activating" });
      // The backend path cannot carry it (not a backend channel).
      broadcastBackendEvent("profile-egress:state", { state: "restricted" });
    } finally {
      setBackendEventEgressGate(null);
    }
    for (const win of [a, b]) {
      expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(
        IPC.event,
        "profile-egress:state",
        { state: "activating" },
      );
    }
  });

  it("a synthesized stream terminal reaches only its window although the gate drops stream channels", () => {
    const owner = makeWindow(11);
    const other = makeWindow(12);
    allWindows.push(owner, other);
    setBackendEventEgressGate(closedGate);
    try {
      const payload = {
        streamId: "s-1",
        message: "D2A_EGRESS_DENIED: profile-activation-stopped",
      };
      sendAiStreamTerminalToWindow(11, "chat:stream-error", payload);
      // The ordinary targeted path stays closed.
      sendBackendEventToWindow(11, "chat:stream-error", payload);
      expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith(
        IPC.event,
        "chat:stream-error",
        payload,
      );
      expect(other.webContents.send).not.toHaveBeenCalled();
    } finally {
      setBackendEventEgressGate(null);
    }
  });

  it("the terminal path refuses every channel other than the four terminals", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = makeWindow(11);
    allWindows.push(owner);
    for (const channel of [
      "chat:stream-chunk",
      "chat:stream-done",
      "cli:stream-chunk",
      "post_effect:partial",
      "profile-egress:state",
    ]) {
      sendAiStreamTerminalToWindow(11, channel, { streamId: "s" });
    }
    expect(owner.webContents.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("the terminal path sends only the closed terminal shapes (R-5)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = makeWindow(11);
    allWindows.push(owner);
    const stopped = "D2A_EGRESS_DENIED: profile-activation-stopped";
    const codex = {
      projectId: "p",
      sessionId: "s",
      grimodexTurnId: "t",
      event: {
        type: "turn-error",
        message: stopped,
        code: "D2A_EGRESS_DENIED",
        retryable: false,
      },
    };
    const refused: Array<[string, unknown]> = [
      ["chat:stream-error", { streamId: "s" }],
      ["chat:stream-error", { streamId: "s", message: "原稿の本文" }],
      ["chat:stream-error", { streamId: "s", message: stopped, text: "x" }],
      ["inline-ai:stream-error", { streamId: "", message: stopped }],
      ["cli:stream-error", { streamId: 42, message: stopped }],
      ["cli:stream-error", [{ streamId: "s", message: stopped }]],
      ["codex-app:event", { streamId: "s", message: stopped }],
      ["codex-app:event", { ...codex, extra: "x" }],
      [
        "codex-app:event",
        { ...codex, event: { ...codex.event, message: "本文" } },
      ],
      [
        "codex-app:event",
        { ...codex, event: { ...codex.event, retryable: true } },
      ],
      [
        "codex-app:event",
        { ...codex, event: { ...codex.event, type: "turn-completed" } },
      ],
      ["codex-app:event", { ...codex, event: { ...codex.event, delta: "x" } }],
    ];
    for (const [channel, payload] of refused) {
      sendAiStreamTerminalToWindow(11, channel, payload);
    }
    expect(owner.webContents.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(refused.length);
  });

  it("every terminal the tracker builds passes the shape check (R-5)", async () => {
    const owner = makeWindow(11);
    allWindows.push(owner);
    const { createAiStreamTerminalTracker } =
      await import("./aiStreamTerminals.js");
    const tracker = createAiStreamTerminalTracker({
      send: sendAiStreamTerminalToWindow,
    });
    tracker.track(11, "send_chat_message_stream", { streamId: "c" });
    tracker.track(11, "send_inline_ai_stream", { streamId: "i" });
    tracker.track(11, "send_cli_chat_stream", { streamId: "l" });
    tracker.track(11, "codex_app_start_turn", {
      projectId: "p",
      sessionId: "s",
      grimodexTurnId: "t",
    });
    expect(tracker.terminateAll()).toBe(4);
    expect(
      owner.webContents.send.mock.calls.map(([, channel]) => channel),
    ).toEqual([
      "chat:stream-error",
      "inline-ai:stream-error",
      "cli:stream-error",
      "codex-app:event",
    ]);
  });
});

describe("NIR-1 invalidation event", () => {
  it("accepts only the Native opaque query binding and refuses renderer spoofing", () => {
    const window = makeWindow(41);
    allWindows.push(window);
    const backend = makeBackend();
    registerEventBus(backend);
    backend.capturedCallback?.(
      "related-scenes:invalidated",
      '{"queryBinding":"query-binding"}',
    );
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "related-scenes:invalidated",
      { queryBinding: "query-binding" },
    );
    window.webContents.send.mockClear();
    emitFromRenderer(window, "related-scenes:invalidated", {
      queryBinding: "query-binding",
    });
    expect(window.webContents.send).not.toHaveBeenCalled();
  });

  it("does not forward malformed payloads or extra Native data", () => {
    const window = makeWindow(42);
    allWindows.push(window);
    const backend = makeBackend();
    registerEventBus(backend);
    for (const payload of [
      "not-json",
      "{}",
      '{"queryBinding":" "}',
      '{"queryBinding":"ok","envelope":"must-not-leak"}',
    ]) {
      backend.capturedCallback?.("related-scenes:invalidated", payload);
    }
    expect(window.webContents.send).not.toHaveBeenCalled();
  });
});

describe("NIR-1 newly usable index notification", () => {
  it("accepts a Native project-only readiness event and refuses extra disclosure", () => {
    const window = makeWindow(43);
    allWindows.push(window);
    const backend = makeBackend();
    registerEventBus(backend);
    backend.capturedCallback?.(
      "related-scenes:index-ready",
      '{"projectId":"project"}',
    );
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "related-scenes:index-ready",
      { projectId: "project" },
    );
    window.webContents.send.mockClear();
    backend.capturedCallback?.(
      "related-scenes:index-ready",
      '{"projectId":"project","count":9}',
    );
    emitFromRenderer(window, "related-scenes:index-ready", {
      projectId: "project",
    });
    expect(window.webContents.send).not.toHaveBeenCalled();
  });
});

describe("NIR-1 Graph readiness notification (CP-3a)", () => {
  it("accepts a Native project-only graph-ready event and refuses extra disclosure and renderer spoofing", () => {
    const window = makeWindow(44);
    allWindows.push(window);
    const backend = makeBackend();
    registerEventBus(backend);
    backend.capturedCallback?.(
      "related-scenes:graph-ready",
      '{"projectId":"project"}',
    );
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "related-scenes:graph-ready",
      { projectId: "project" },
    );
    window.webContents.send.mockClear();
    for (const payload of [
      "not-json",
      "{}",
      '{"projectId":" "}',
      '{"projectId":"project","count":9}',
      '{"projectId":"project","queryBinding":"must-not-leak"}',
      `{"projectId":"${"p".repeat(201)}"}`,
      '{"projectId":7}',
      '["project"]',
    ]) {
      backend.capturedCallback?.("related-scenes:graph-ready", payload);
    }
    emitFromRenderer(window, "related-scenes:graph-ready", {
      projectId: "project",
    });
    expect(window.webContents.send).not.toHaveBeenCalled();
  });
});

describe("Mastra agent turn progress sender", () => {
  it("sends reply text only to the captured window", () => {
    const owner = makeWindow(1);
    const other = makeWindow(2);
    allWindows.push(other, owner);
    const sender = { id: owner.webContents.id };
    const progress = createMastraAgentTurnProgressSender(
      sender,
      PROGRESS_TURN_ID,
    );
    sender.id = other.webContents.id;
    progress.send({ kind: "response-text", text: "" });
    for (const text of ["A", "B"])
      progress.send({ kind: "response-text", text });
    expect(owner.webContents.send.mock.calls).toEqual(
      ["A", "B"].map((text, index) => [
        IPC.event,
        "mastra:agent-turn-progress",
        {
          turnId: PROGRESS_TURN_ID,
          sequence: index + 1,
          event: { kind: "response-text", text },
        },
      ]),
    );
    expect(other.webContents.send).not.toHaveBeenCalled();
  });

  it("writes no reply text to the console when the window is unavailable", () => {
    const owner = makeWindow(1);
    allWindows.push(owner);
    owner.webContents.send.mockImplementation(() => {
      throw new Error("destroyed");
    });
    const logs = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const progress = createMastraAgentTurnProgressSender(
      owner.webContents,
      PROGRESS_TURN_ID,
    );
    const text = "private-reply-marker";
    progress.send({ kind: "response-text", text });
    expect(owner.webContents.send).toHaveBeenCalledOnce();
    for (const log of logs)
      expect(JSON.stringify(log.mock.calls)).not.toContain(text);
  });

  it("does not broadcast agent turn progress", () => {
    allWindows.push(makeWindow(1), makeWindow(2));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    broadcastMainEvent("mastra:agent-turn-progress", {
      turnId: PROGRESS_TURN_ID,
      sequence: 1,
      event: { kind: "response-text", text: "A" },
    });
    broadcastMainEvent("updater:download-progress", { downloaded: 1 });
    for (const win of allWindows)
      expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(
        IPC.event,
        "updater:download-progress",
        { downloaded: 1 },
      );
  });

  it("binds the captured sender and emits consecutive sequences to that window only", () => {
    const owner = makeWindow(21);
    const other = makeWindow(22);
    allWindows.push(owner, other);
    const sender = { id: 21 };
    const progress = createMastraAgentTurnProgressSender(
      sender,
      PROGRESS_TURN_ID,
    );
    sender.id = 22;

    progress.send(STOPPED_PROGRESS);
    progress.send(STOPPED_PROGRESS);

    expect(owner.webContents.send).toHaveBeenNthCalledWith(
      1,
      IPC.event,
      "mastra:agent-turn-progress",
      { turnId: PROGRESS_TURN_ID, sequence: 1, event: STOPPED_PROGRESS },
    );
    expect(owner.webContents.send).toHaveBeenNthCalledWith(
      2,
      IPC.event,
      "mastra:agent-turn-progress",
      { turnId: PROGRESS_TURN_ID, sequence: 2, event: STOPPED_PROGRESS },
    );
    expect(other.webContents.send).not.toHaveBeenCalled();
  });

  it("drops invalid events and does not consume a sequence number", () => {
    const owner = makeWindow(31);
    allWindows.push(owner);
    const progress = createMastraAgentTurnProgressSender(
      owner.webContents,
      PROGRESS_TURN_ID,
    );
    progress.send({ kind: "tool", toolName: "unlisted" } as never);
    progress.send(STOPPED_PROGRESS);

    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC.event,
      "mastra:agent-turn-progress",
      { turnId: PROGRESS_TURN_ID, sequence: 1, event: STOPPED_PROGRESS },
    );
  });

  it("swallows a missing or disappearing target window", () => {
    const gone = makeWindow(41);
    gone.destroyed = true;
    allWindows.push(gone);
    const progress = createMastraAgentTurnProgressSender(
      gone.webContents,
      PROGRESS_TURN_ID,
    );

    expect(() => progress.send(STOPPED_PROGRESS)).not.toThrow();
    expect(gone.webContents.send).not.toHaveBeenCalled();

    const missing = createMastraAgentTurnProgressSender(
      { id: 42 },
      PROGRESS_TURN_ID,
    );
    expect(() => missing.send(STOPPED_PROGRESS)).not.toThrow();
  });

  it("swallows a target that disappears during send", () => {
    const target = makeWindow(51);
    allWindows.push(target);
    target.webContents.send.mockImplementation(() => {
      throw new Error("destroyed");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const progress = createMastraAgentTurnProgressSender(
      target.webContents,
      PROGRESS_TURN_ID,
    );

    expect(() => progress.send(STOPPED_PROGRESS)).not.toThrow();
  });
});
