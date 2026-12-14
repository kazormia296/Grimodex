/**
 * windowChrome の単体テスト（設計書 §8 S6）。
 * - buildMainWindowOptions: §6.1 パリティ表 + §6.7 window-state 復元優先
 * - applicationMenuPolicy: §6.1 メニュー方針（zoom ロールなし）
 * - createCloseVetoController: §6.4 の 4 手順 + 1,500ms タイマ満了パス
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applicationMenuPolicy,
  buildMainWindowOptions,
  CLOSE_VETO_TIMEOUT_MS,
  createCloseVetoController,
  MAIN_WINDOW_DEFAULTS,
  TRAFFIC_LIGHT_POSITION,
} from "./windowChrome.js";
import type { CloseVetoController } from "./windowChrome.js";
import type { WindowBounds } from "./windowState.js";

const PRIMARY: WindowBounds = { x: 0, y: 0, width: 1920, height: 1080 };

describe("buildMainWindowOptions (§6.1 パリティ表)", () => {
  it("linux: frameless でも native resize が有効な opaque window を作る", () => {
    const { options, startMaximized } = buildMainWindowOptions({
      platform: "linux",
      savedState: undefined,
      displayWorkAreas: [PRIMARY],
    });
    expect(options.frame).toBe(false);
    expect(options.titleBarStyle).toBeUndefined();
    expect(options.trafficLightPosition).toBeUndefined();
    expect(options.width).toBe(800);
    expect(options.height).toBe(600);
    expect(options.minWidth).toBe(600);
    expect(options.minHeight).toBe(400);
    expect(options.resizable).toBe(true);
    expect(options.transparent).toBe(false);
    expect(options.backgroundColor).toBe("#000000");
    expect(options.show).toBe(false);
    expect(startMaximized).toBe(false);
  });

  it("win32: frame:false（linux と同じ decorations:false 写像）", () => {
    const { options } = buildMainWindowOptions({
      platform: "win32",
      savedState: undefined,
      displayWorkAreas: [PRIMARY],
    });
    expect(options.frame).toBe(false);
    expect(options.titleBarStyle).toBeUndefined();
  });

  it("darwin: titleBarStyle hidden + trafficLightPosition（frame は残す）", () => {
    const { options } = buildMainWindowOptions({
      platform: "darwin",
      savedState: undefined,
      displayWorkAreas: [PRIMARY],
    });
    expect(options.frame).toBeUndefined();
    expect(options.titleBarStyle).toBe("hidden");
    expect(options.trafficLightPosition).toEqual(TRAFFIC_LIGHT_POSITION);
  });

  it("保存済み bounds（画面内）はデフォルトより優先して復元される（§6.7）", () => {
    const { options } = buildMainWindowOptions({
      platform: "linux",
      savedState: {
        bounds: { x: 120, y: 80, width: 1280, height: 720 },
        maximized: false,
      },
      displayWorkAreas: [PRIMARY],
    });
    expect(options.x).toBe(120);
    expect(options.y).toBe(80);
    expect(options.width).toBe(1280);
    expect(options.height).toBe(720);
  });

  it("画面外の保存 bounds は捨ててデフォルト位置に落とす", () => {
    const { options } = buildMainWindowOptions({
      platform: "linux",
      savedState: {
        bounds: { x: 4000, y: 4000, width: 1280, height: 720 },
        maximized: false,
      },
      displayWorkAreas: [PRIMARY],
    });
    expect(options.x).toBeUndefined();
    expect(options.y).toBeUndefined();
    expect(options.width).toBe(MAIN_WINDOW_DEFAULTS.width);
    expect(options.height).toBe(MAIN_WINDOW_DEFAULTS.height);
  });

  it("最小サイズ未満の保存 bounds は min 600x400 へクランプ", () => {
    const { options } = buildMainWindowOptions({
      platform: "linux",
      savedState: {
        bounds: { x: 10, y: 10, width: 320, height: 200 },
        maximized: false,
      },
      displayWorkAreas: [PRIMARY],
    });
    expect(options.width).toBe(600);
    expect(options.height).toBe(400);
  });

  it("maximized:true の保存 state は startMaximized で復元される", () => {
    const { options, startMaximized } = buildMainWindowOptions({
      platform: "linux",
      savedState: {
        bounds: { x: 120, y: 80, width: 1280, height: 720 },
        maximized: true,
      },
      displayWorkAreas: [PRIMARY],
    });
    expect(startMaximized).toBe(true);
    // unmaximize 後に戻る normal bounds も同時に復元される
    expect(options.width).toBe(1280);
  });

  it("画面外 bounds でも maximized は現ディスプレイで復元する", () => {
    const { options, startMaximized } = buildMainWindowOptions({
      platform: "linux",
      savedState: {
        bounds: { x: 4000, y: 4000, width: 1280, height: 720 },
        maximized: true,
      },
      displayWorkAreas: [PRIMARY],
    });
    expect(startMaximized).toBe(true);
    expect(options.x).toBeUndefined();
  });
});

describe("applicationMenuPolicy (§6.1 メニュー方針)", () => {
  it("win/linux は null メニュー（Menu.setApplicationMenu(null)）", () => {
    expect(applicationMenuPolicy("linux")).toEqual({ kind: "null" });
    expect(applicationMenuPolicy("win32")).toEqual({ kind: "null" });
  });

  it("macOS は appMenu/editMenu/windowMenu の最小ロール構成", () => {
    const policy = applicationMenuPolicy("darwin");
    expect(policy.kind).toBe("roles");
    if (policy.kind !== "roles") return;
    expect(policy.roles).toContain("editMenu");
    expect(policy.roles).toContain("windowMenu");
  });

  it("zoomHotkeysEnabled:false パリティ: zoom 系ロールを載せない", () => {
    const policy = applicationMenuPolicy("darwin");
    if (policy.kind !== "roles") throw new Error("expected roles policy");
    const roles = policy.roles as readonly string[];
    expect(roles).not.toContain("viewMenu");
    expect(roles).not.toContain("zoomIn");
    expect(roles).not.toContain("zoomOut");
    expect(roles).not.toContain("resetZoom");
  });
});

describe("createCloseVetoController (§6.4 close veto プロトコル)", () => {
  let requestClose: ReturnType<typeof vi.fn>;
  let forceClose: ReturnType<typeof vi.fn>;
  let controller: CloseVetoController;
  const confirm = vi.fn(async () => false);
  function reply(veto = false) {
    controller.onReply({ ...requestClose.mock.calls.at(-1)![0], veto });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    requestClose = vi.fn();
    forceClose = vi.fn();
    controller = createCloseVetoController({
      requestClose: requestClose as () => void,
      issue: forceClose as () => void,
      canIssue: () => true,
      confirm: confirm.mockClear(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("未登録の窓でも同期 veto して勝手に閉じない", () => {
    expect(controller.onCloseEvent()).toBe(false);
    vi.advanceTimersByTime(1501);
    expect(requestClose).not.toHaveBeenCalled();
    expect(forceClose).not.toHaveBeenCalled();
  });

  it("手順 1: 登録済みなら preventDefault + close-requested 送信 + タイマ開始", () => {
    controller.setHandlerRegistered(true);
    expect(controller.onCloseEvent()).toBe(false);
    expect(requestClose).toHaveBeenCalledTimes(1);
    expect(forceClose).not.toHaveBeenCalled();
  });

  it("最終了承での通常 close の同期中に一度だけ通し、再入や次回は通さない", () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    reply();
    reply();
    const requestId = requestClose.mock.calls[0][0].requestId;
    expect(
      controller.control({ phase: "continue", requestId, discard: false }),
    ).toBe(true);
    expect(
      controller.control({ phase: "continue", requestId, discard: true }),
    ).toBe(false);
    expect(forceClose).not.toHaveBeenCalled();
    const results: boolean[] = [];
    forceClose.mockImplementation(() =>
      results.push(controller.onCloseEvent(), controller.onCloseEvent()),
    );
    reply();
    reply();
    expect(forceClose).toHaveBeenCalledExactlyOnceWith("close");
    expect(results).toEqual([true, false]);
    expect(controller.onCloseEvent()).toBe(false);
    vi.advanceTimersByTime(2001);
    expect(controller.pending()).toBe(true);
    expect(requestClose.mock.calls.at(-1)![0].phase).toBe("final");
    controller.cancel(); // 明示の will-prevent-unload
    expect(requestClose).toHaveBeenLastCalledWith({
      phase: "cancel",
      requestId,
    });
    expect(controller.onCloseEvent()).toBe(false);
    expect(requestClose.mock.calls.at(-1)![0].requestId).not.toBe(requestId);
  });

  it("veto=true 応答では閉じず、次の close 要求で改めて問い合わせる", () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    reply(true);
    reply(); // 取消の受領
    expect(forceClose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS * 2);
    expect(forceClose).not.toHaveBeenCalled(); // veto でタイマも破棄済み
    expect(controller.onCloseEvent()).toBe(false); // 再問い合わせ
    expect(requestClose.mock.calls.map(([m]) => m.phase)).toEqual([
      "request",
      "cancel",
      "request",
    ]);
  });

  it("1,500ms 無応答だけで再 close しない", () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS - 1);
    expect(forceClose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(forceClose).not.toHaveBeenCalled();
    expect(controller.onCloseEvent()).toBe(false);
  });

  it.each([false, true])(
    "確認中・待った後・次回中の旧返事は無効（静止中 %s）",
    async (saving) => {
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      const old = requestClose.mock.calls[0][0];
      if (saving) {
        reply();
        reply();
        controller.setUnresponsive(true);
      } else vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS);
      expect(confirm).toHaveBeenCalledOnce();
      controller.onReply({ ...old, veto: false });
      await Promise.resolve();
      expect(requestClose).toHaveBeenLastCalledWith({
        ...old,
        phase: "cancel",
      });
      controller.setUnresponsive(false);
      controller.onCloseEvent();
      controller.onReply({ ...old, veto: false });
      expect(
        controller.control({
          phase: "continue",
          requestId: old.requestId,
          discard: true,
        }),
      ).toBe(false);
      expect(forceClose).not.toHaveBeenCalled();
    },
  );

  it("静止中に固まっても Electron の unresponsive 通知だけに頼らない", async () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    reply();
    reply();
    await vi.advanceTimersByTimeAsync(3001);
    expect(confirm).toHaveBeenCalledOnce();
    expect(forceClose).not.toHaveBeenCalled();
    expect(controller.pending()).toBe(false);
  });

  it("破棄発行後は無応答からの復帰や登録変更だけで旧番号を解かない", () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    reply();
    reply();
    const { requestId } = requestClose.mock.calls[0][0];
    controller.control({ requestId, phase: "continue", discard: true });
    reply();
    controller.setUnresponsive(true);
    vi.advanceTimersByTime(2100);
    expect(controller.pending()).toBe(true);
    controller.onCloseEvent();
    controller.setUnresponsive(false);
    controller.setHandlerRegistered(false);
    expect(controller.pending()).toBe(true);
    controller.dispose();
    expect(controller.pending()).toBe(false);
    expect(requestClose.mock.calls.at(-1)![0].phase).toBe("final");
    expect(forceClose).toHaveBeenCalledExactlyOnceWith("discard");
  });

  it.each(["送信例外", "返信なし", "拒否"])(
    "取消の%s後に同じ番号で再送し受領後だけ止める",
    (failure) => {
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      reply();
      reply();
      const { requestId } = requestClose.mock.calls[0][0];
      controller.control({ requestId, phase: "continue", discard: true });
      if (failure === "送信例外")
        requestClose.mockImplementationOnce(() => {
          throw Error();
        });
      reply(true);
      const cancel = { requestId, phase: "cancel" } as const;
      expect(requestClose).toHaveBeenLastCalledWith(cancel);
      if (failure === "拒否") reply(true);
      controller.onReply({ ...cancel, requestId: requestId + 1, veto: false });
      requestClose.mockClear();
      vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS);
      expect(requestClose).toHaveBeenCalledExactlyOnceWith(cancel);
      reply();
      vi.advanceTimersByTime(5000);
      expect(requestClose).toHaveBeenCalledOnce();
      expect(forceClose).not.toHaveBeenCalled();
    },
  );

  it("未受領の取消は担当不在中に別の close があっても復帰だけで再送する", () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    const { requestId } = requestClose.mock.calls[0][0];
    reply(true);
    const cancel = { requestId, phase: "cancel" } as const;
    expect(requestClose).toHaveBeenLastCalledWith(cancel);
    controller.cancel(); // 同じ離脱の拒否を重ねて観測しても、即時の二重送信はしない。
    expect(requestClose).toHaveBeenCalledTimes(2);
    controller.setHandlerRegistered(false);
    requestClose.mockClear();
    expect(controller.onCloseEvent()).toBe(false);
    expect(requestClose).not.toHaveBeenCalled();
    controller.setHandlerRegistered(true);
    expect(requestClose).toHaveBeenCalledExactlyOnceWith(cancel);
    vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS);
    expect(requestClose).toHaveBeenCalledTimes(2);
    expect(requestClose).toHaveBeenLastCalledWith(cancel);
    reply();
    vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS);
    expect(requestClose).toHaveBeenCalledTimes(2);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("取消は担当の不在を受領にせず、登録の復帰で再送し、文書退場で回収する", () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    const { requestId } = requestClose.mock.calls[0][0];
    controller.setHandlerRegistered(false);
    controller.onReply({ requestId, phase: "cancel", veto: false });
    requestClose.mockClear();
    controller.setHandlerRegistered(true);
    expect(requestClose).toHaveBeenCalledExactlyOnceWith({
      requestId,
      phase: "cancel",
    });
    controller.dispose();
    controller.setHandlerRegistered(true);
    vi.advanceTimersByTime(5000);
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it("通過後に窓が固まったままなら、新しい閉じる操作で確認でき、待つでも編集は解かない", async () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    reply();
    reply();
    const { requestId } = requestClose.mock.calls[0][0];
    controller.control({ requestId, phase: "continue", discard: false });
    forceClose.mockImplementationOnce(() =>
      expect(controller.onCloseEvent()).toBe(true),
    );
    reply();
    controller.setUnresponsive(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(confirm).not.toHaveBeenCalled();
    expect(controller.onCloseEvent()).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(confirm).toHaveBeenCalledOnce();
    expect(forceClose).toHaveBeenCalledExactlyOnceWith("close");
    expect(controller.pending()).toBe(true);
    expect(requestClose.mock.calls.at(-1)![0].phase).toBe("final");
    confirm.mockResolvedValueOnce(true);
    controller.onCloseEvent();
    await vi.advanceTimersByTimeAsync(1500);
    expect(forceClose.mock.calls).toEqual([["close"], ["force"]]);
    controller.dispose();
  });

  it("問い合わせ中の二重 close 要求は再送しない", () => {
    controller.setHandlerRegistered(true);
    expect(controller.onCloseEvent()).toBe(false);
    expect(controller.onCloseEvent()).toBe(false);
    expect(requestClose).toHaveBeenCalledTimes(1);
  });

  it("問い合わせ前の reply（迷子 reply）は無視される", () => {
    controller.setHandlerRegistered(true);
    controller.onReply({ requestId: 1, phase: "request", veto: false });
    expect(forceClose).not.toHaveBeenCalled();
    expect(controller.onCloseEvent()).toBe(false); // 状態は汚れていない
  });

  it("dispose で進行中タイマを破棄する（closed 後の close 発行なし）", () => {
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    controller.dispose();
    vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS * 2);
    expect(forceClose).not.toHaveBeenCalled();
  });

  it("登録解除・配達例外・発行例外で番号を失効する", async () => {
    controller.setHandlerRegistered(true);
    requestClose.mockImplementationOnce(() => {
      throw Error();
    });
    controller.onCloseEvent();
    reply();
    await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);
    expect(confirm).toHaveBeenCalledOnce();
    expect(controller.pending()).toBe(false);
    expect(forceClose).not.toHaveBeenCalled();
    controller.onCloseEvent();
    controller.setHandlerRegistered(false);
    expect(controller.pending()).toBe(false);
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    reply();
    reply();
    const { requestId } = requestClose.mock.calls.at(-1)![0];
    controller.control({ phase: "continue", requestId, discard: true });
    forceClose.mockImplementationOnce(() => {
      throw Error();
    });
    reply();
    expect(requestClose).toHaveBeenLastCalledWith({
      requestId,
      phase: "cancel",
    });
    expect(controller.onCloseEvent()).toBe(false);
  });

  it("1,500ms の後もそれでも閉じるだけが本人を一度閉じる", async () => {
    expect(CLOSE_VETO_TIMEOUT_MS).toBe(1500);
    confirm.mockResolvedValueOnce(true);
    controller.onCloseEvent();
    await vi.advanceTimersByTimeAsync(1500);
    expect(forceClose).toHaveBeenCalledExactlyOnceWith("force");
  });
});
