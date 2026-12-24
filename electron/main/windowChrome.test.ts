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
  type CloseVetoMark,
  createCloseVetoController,
  formatCloseVetoMark,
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
  const confirm = vi.fn(async (_signal: AbortSignal) => false);
  function holdDialog() {
    let resolve!: (answer: boolean) => void;
    let reject!: (reason: Error) => void;
    confirm.mockReturnValueOnce(
      new Promise<boolean>((ok, fail) => {
        resolve = ok;
        reject = fail;
      }),
    );
    return { resolve, reject };
  }
  const signal = () => confirm.mock.calls.at(-1)![0];
  const canIssue = vi.fn(() => true);
  const mark = vi.fn<(m: CloseVetoMark) => void>();
  const marks = () => mark.mock.calls.map(([m]) => m);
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
      canIssue: canIssue.mockReset(),
      confirm: confirm.mockReset(),
      mark: mark.mockReset(),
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
    "取消の後・次回中の旧返事と旧 control は無効（静止中 %s）",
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
      await Promise.resolve();
      controller.onReply({ ...old, veto: false });
      expect(
        controller.control({
          phase: "continue",
          requestId: old.requestId,
          discard: false,
        }),
      ).toBe(false);
      expect(requestClose).toHaveBeenLastCalledWith({
        ...old,
        phase: "cancel",
      });
      controller.setUnresponsive(false);
      controller.onCloseEvent();
      const next = requestClose.mock.calls.at(-1)![0];
      controller.onReply({ ...old, veto: false });
      expect(requestClose).toHaveBeenLastCalledWith(next);
      reply();
      reply();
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

  it.each([false, true, "例外"])(
    "固まりを検知済みでも request を送り、再開後は確認の結果（%s）を捨てて保存と final を待つ",
    async (answer) => {
      const dialog = holdDialog();
      controller.setHandlerRegistered(true);
      controller.setUnresponsive(true);
      controller.onCloseEvent();
      expect(requestClose).toHaveBeenCalledBefore(confirm);
      const { requestId } = requestClose.mock.calls[0][0];
      expect(confirm).toHaveBeenCalledWith(signal(), "resumable");
      controller.onReply({ requestId, phase: "request", veto: false });
      expect(signal().aborted).toBe(true);
      if (typeof answer === "boolean") dialog.resolve(answer);
      else dialog.reject(Error());
      await Promise.resolve();
      expect(requestClose.mock.calls.map(([m]) => m.phase)).toEqual([
        "request",
        "continue",
      ]);
      expect(marks().some((m) => m.event === "dialog-answer")).toBe(false);
      reply();
      vi.advanceTimersByTime(1500);
      reply();
      expect(forceClose).not.toHaveBeenCalled();
      expect(
        controller.control({ requestId, phase: "continue", discard: false }),
      ).toBe(true);
      expect(requestClose).toHaveBeenLastCalledWith({
        requestId,
        phase: "final",
        discard: false,
      });
      expect(forceClose).not.toHaveBeenCalled();
      forceClose.mockImplementationOnce(() => controller.onCloseEvent());
      reply();
      expect(forceClose).toHaveBeenCalledExactlyOnceWith("close");
    },
  );

  it("次の段の確認は一つだけ開き、古い確認の結果で閉じない", async () => {
    const first = holdDialog();
    const second = holdDialog();
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    vi.advanceTimersByTime(1500);
    const old = signal();
    reply();
    expect(old.aborted).toBe(true);
    vi.advanceTimersByTime(1500);
    controller.setUnresponsive(true);
    controller.onCloseEvent();
    expect(confirm).toHaveBeenCalledTimes(2);
    const next = signal();
    first.resolve(true);
    await Promise.resolve();
    expect(next.aborted).toBe(false);
    expect(forceClose).not.toHaveBeenCalled();
    reply(true);
    expect(next.aborted).toBe(true);
    second.resolve(true);
    await Promise.resolve();
    expect(controller.pending()).toBe(false);
    expect(requestClose.mock.calls.map(([m]) => m.phase)).toEqual([
      "request",
      "continue",
      "cancel",
    ]);
    expect(forceClose).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "保存中の確認は control で再開し、遅い final でも通常発行は一度だけ（破棄 %s）",
    async (discard) => {
      const saving = holdDialog();
      const final = holdDialog();
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      reply();
      reply();
      const { requestId } = requestClose.mock.calls[0][0];
      vi.advanceTimersByTime(3000);
      expect(requestClose).toHaveBeenCalledTimes(3);
      expect(
        controller.control({
          requestId: requestId + 1,
          phase: "continue",
          discard,
        }),
      ).toBe(false);
      expect(signal().aborted).toBe(false);
      expect(
        controller.control({ requestId, phase: "continue", discard }),
      ).toBe(true);
      expect(signal().aborted).toBe(true);
      saving.resolve(false);
      await Promise.resolve();
      vi.advanceTimersByTime(1500);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(confirm).toHaveBeenLastCalledWith(
        signal(),
        discard ? "cancelable" : "resumable",
      );
      controller.onReply({ requestId, phase: "continue", veto: false });
      controller.onReply({
        requestId,
        phase: "final",
        discard: !discard,
        veto: true,
      });
      expect(signal().aborted).toBe(false);
      expect(forceClose).not.toHaveBeenCalled();
      forceClose.mockImplementationOnce(() => controller.onCloseEvent());
      reply();
      expect(signal().aborted).toBe(true);
      final.resolve(true);
      await Promise.resolve();
      reply();
      expect(forceClose).toHaveBeenCalledExactlyOnceWith(
        discard ? "discard" : "close",
      );
      expect(marks().filter((m) => m.event === "resumed")).toMatchObject([
        { phase: "continue" },
        { phase: "final" },
      ]);
      expect(marks().some((m) => m.event === "cancel")).toBe(false);
    },
  );

  it("前段は送れても探りの送信例外後は再開しない", async () => {
    const dialog = holdDialog();
    controller.setHandlerRegistered(true);
    controller.onCloseEvent();
    reply();
    reply();
    requestClose.mockImplementationOnce(() => {
      throw Error();
    });
    controller.setUnresponsive(true);
    expect(confirm).toHaveBeenCalledWith(signal(), "cancelable");
    reply();
    expect(
      controller.control({
        requestId: requestClose.mock.calls[0][0].requestId,
        phase: "continue",
        discard: false,
      }),
    ).toBe(false);
    expect(signal().aborted).toBe(false);
    dialog.resolve(false);
    await Promise.resolve();
    expect(controller.pending()).toBe(false);
    expect(forceClose).not.toHaveBeenCalled();
  });

  it("保存を待たずに閉じる選択が先なら、遅い返事は採らない", async () => {
    controller.setHandlerRegistered(true);
    confirm.mockResolvedValueOnce(true);
    controller.onCloseEvent();
    await vi.advanceTimersByTimeAsync(1500);
    reply();
    expect(requestClose).toHaveBeenCalledOnce();
    expect(forceClose).toHaveBeenCalledExactlyOnceWith("force");
  });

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
    expect(confirm).toHaveBeenCalledExactlyOnceWith(signal(), "issued");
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

  describe("close veto の診断の印", () => {
    afterEach(() => {
      for (const m of marks()) {
        expect(formatCloseVetoMark(m)).not.toMatch(
          /\b(?:errors?|exceptions?|failed|failure|fatal|panic(?:ked)?|crash(?:ed)?|uncaught|unhandled|EACCES|EADDRINUSE|ECONNREFUSED|ENOENT|ENOMEM|EPERM|ETIMEDOUT)\b/i,
        );
      }
    });

    it.each([false, true])("保存から発行までの経過（破棄 %s）", (discard) => {
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      const { requestId } = requestClose.mock.calls[0][0];
      vi.advanceTimersByTime(20);
      reply();
      reply();
      vi.advanceTimersByTime(30);
      controller.control({ requestId, phase: "continue", discard });
      forceClose.mockImplementationOnce(() => controller.onCloseEvent());
      reply();
      const action = discard ? "discard" : "close";
      expect(forceClose).toHaveBeenCalledExactlyOnceWith(action);
      expect(marks()).toEqual([
        { event: "saving", requestId, elapsedMs: 20 },
        { event: "final-sent", requestId, phase: "final", elapsedMs: 50 },
        { event: "issued", requestId, action, elapsedMs: 50 },
      ]);
    });

    it("無応答で待つときは確認前の段を残し、発行せず取り消す", async () => {
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      const { requestId } = requestClose.mock.calls[0][0];
      const timing = { requestId, elapsedMs: CLOSE_VETO_TIMEOUT_MS };
      await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);
      expect(marks()).toEqual([
        { event: "ask", ...timing, phase: "request", cause: "timer" },
        { event: "dialog-open", ...timing },
        { event: "dialog-answer", ...timing, choice: "wait" },
        { event: "cancel", ...timing, phase: "request" },
      ]);
      expect(forceClose).not.toHaveBeenCalled();
    });

    it("未登録でも確認で閉じる選択と強制発行を区別する", async () => {
      confirm.mockResolvedValueOnce(true);
      controller.onCloseEvent();
      await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);
      expect(marks()).toMatchObject([
        { event: "request-skipped", reason: "unregistered" },
        { event: "ask", phase: "request", cause: "timer" },
        { event: "dialog-open" },
        { event: "dialog-answer", choice: "close-anyway" },
        { event: "issued", action: "force" },
      ]);
      expect(forceClose).toHaveBeenCalledExactlyOnceWith("force");
    });

    it("確認中は同じ番号・同じ段の遅着だけで再開を記す", async () => {
      const dialog = holdDialog();
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      reply();
      const { requestId } = requestClose.mock.calls[0][0];
      controller.setUnresponsive(true);
      controller.onReply({
        requestId: requestId + 1,
        phase: "continue",
        veto: false,
      });
      controller.onReply({ requestId, phase: "request", veto: true });
      expect(
        controller.control({ requestId, phase: "continue", discard: false }),
      ).toBe(false);
      expect(signal().aborted).toBe(false);
      reply();
      expect(signal().aborted).toBe(true);
      dialog.resolve(false);
      await Promise.resolve();
      expect(marks()).toMatchObject([
        { event: "ask", phase: "continue", cause: "unresponsive" },
        { event: "dialog-open" },
        { event: "reply-late", requestId, phase: "request" },
        { event: "control-ignored", reason: "not-saving" },
        { event: "reply-late", requestId, phase: "continue" },
        { event: "resumed", requestId, phase: "continue" },
        { event: "saving" },
      ]);
      expect(forceClose).not.toHaveBeenCalled();
    });

    it("要求時に発行不可で確認もできなければ、例外の内容は記さない", async () => {
      canIssue.mockReturnValue(false);
      confirm.mockRejectedValueOnce(new Error("private"));
      controller.onCloseEvent();
      await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);
      expect(marks()).toMatchObject([
        { event: "ask", phase: "request", cause: "unavailable" },
        { event: "dialog-open" },
        { event: "dialog-answer", choice: "unavailable" },
        { event: "cancel", phase: "request" },
      ]);
      expect(JSON.stringify(marks())).not.toContain("private");
      expect(forceClose).not.toHaveBeenCalled();
    });

    it.each([true, false])("取消前に理由を記す（veto %s）", (veto) => {
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      canIssue.mockReturnValue(false);
      reply(veto);
      const reason = veto ? "veto" : "cannot-issue";
      expect(marks()).toMatchObject([
        { event: "reply-vetoed", phase: "request", reason },
        { event: "cancel", phase: "request" },
      ]);
      expect(forceClose).not.toHaveBeenCalled();
    });

    it("保存中の再照会は返事で数え直さず、10 回のうち 1・10 回目だけ記す", () => {
      controller.setHandlerRegistered(true);
      controller.onCloseEvent();
      reply();
      reply();
      for (let n = 0; n < 10; n++) {
        vi.advanceTimersByTime(CLOSE_VETO_TIMEOUT_MS);
        reply();
      }
      expect(requestClose).toHaveBeenCalledTimes(12);
      expect(marks()).toMatchObject([
        { event: "saving" },
        { event: "probe", probe: 1, elapsedMs: 1500 },
        { event: "probe", probe: 10, elapsedMs: 15000 },
      ]);
    });

    it("採らない control は cancel 以外で理由を区別する", () => {
      controller.setHandlerRegistered(true);
      const control = (requestId: number) =>
        controller.control({ requestId, phase: "continue", discard: true });
      controller.control({ requestId: 1, phase: "cancel" });
      control(1);
      controller.onCloseEvent();
      const { requestId } = requestClose.mock.calls[0][0];
      control(requestId + 1);
      control(requestId);
      reply();
      reply();
      canIssue.mockReturnValueOnce(false);
      control(requestId);
      control(requestId);
      reply();
      control(requestId);
      const ignored = marks().filter((m) => m.event === "control-ignored");
      expect(ignored).toMatchObject([
        { requestId: 1, reason: "no-request" },
        { requestId: requestId + 1, reason: "stale" },
        { requestId, reason: "not-saving" },
        { requestId, reason: "cannot-issue" },
        { requestId, reason: "issued" },
      ]);
    });

    it("印が例外を投げても確認と発行を妨げない", async () => {
      mark.mockImplementation(() => {
        throw Error();
      });
      confirm.mockResolvedValueOnce(true);
      controller.setUnresponsive(true);
      controller.onCloseEvent();
      await Promise.resolve();
      expect(marks()).toContainEqual(
        expect.objectContaining({ event: "ask", cause: "unresponsive" }),
      );
      expect(confirm).toHaveBeenCalledWith(signal(), "cancelable");
      expect(forceClose).toHaveBeenCalledExactlyOnceWith("force");
    });
  });
});

it("formatCloseVetoMark は値のある指定キーだけを決まった順で 1 行にする", () => {
  const input = {
    elapsedMs: 0,
    probe: 10,
    action: "force",
    choice: "close-anyway",
    reason: "cannot-issue",
    cause: "timer",
    phase: "request",
    requestId: 3,
    event: "ask",
    extra: "failed",
  } as const;
  expect(formatCloseVetoMark(input)).toBe(
    "[close-veto] event=ask requestId=3 phase=request cause=timer reason=cannot-issue choice=close-anyway action=force probe=10 elapsedMs=0",
  );
  expect(formatCloseVetoMark({ event: "dialog-open" })).toBe(
    "[close-veto] event=dialog-open",
  );
});
