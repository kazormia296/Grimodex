import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentTextBatcher,
  type ScheduleAgentTextFrame,
} from "./agentTextBatcher";

describe("Agent の本文をまとめて反映する処理", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("注入した予約と取消で複数の応答を一度に反映する", () => {
    const publish = vi.fn();
    const schedule = vi.fn<ScheduleAgentTextFrame>(() => 1);
    const cancel = vi.fn();
    const batcher = createAgentTextBatcher(publish, schedule, cancel);

    batcher.push("first");
    batcher.push("second");

    expect(publish).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledOnce();
    schedule.mock.calls[0]![0]();
    expect(cancel).toHaveBeenCalledExactlyOnceWith(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith("first\n\nsecond");
  });

  it("明示的な反映で末尾の本文を同期的に出す", () => {
    const publish = vi.fn();
    const batcher = createAgentTextBatcher(publish, () => 1);

    batcher.push("tail");
    batcher.flush();
    batcher.dispose();

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith("tail");
  });

  it("複数回に分けて反映しても段落の区切りを保つ", () => {
    const scheduled: Array<() => void> = [];
    let content = "";
    const batcher = createAgentTextBatcher(
      (text) => {
        content += text;
      },
      (callback) => {
        scheduled.push(callback);
        return scheduled.length;
      },
      vi.fn(),
    );

    batcher.push("first");
    scheduled.shift()?.();
    batcher.push("second");
    scheduled.shift()?.();

    expect(content).toBe("first\n\nsecond");
  });

  it("非表示のウィンドウではタイマーで本文を反映する", () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { hidden: true });
    const requestFrame = vi.fn(() => 1);
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    const publish = vi.fn();
    const batcher = createAgentTextBatcher(publish);

    batcher.push("受信した本文");
    expect(publish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);

    expect(requestFrame).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith("受信した本文");
  });

  it("表示中のウィンドウでは描画フレームで本文を反映する", () => {
    vi.stubGlobal("document", { hidden: false });
    const requestFrame = vi.fn<(callback: FrameRequestCallback) => number>(
      () => 1,
    );
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const publish = vi.fn();
    const batcher = createAgentTextBatcher(publish);

    batcher.push("受信した本文");
    expect(publish).not.toHaveBeenCalled();
    expect(requestFrame).toHaveBeenCalledOnce();
    requestFrame.mock.calls[0]![0](0);
    expect(publish).toHaveBeenCalledExactlyOnceWith("受信した本文");
  });

  it("可視性が変わり予約番号が重なっても予約元ごとに取り消す", () => {
    const documentState = { hidden: false };
    vi.stubGlobal("document", documentState);
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn(() => 1),
    );
    vi.stubGlobal(
      "setTimeout",
      vi.fn(() => 1),
    );
    const cancelFrame = vi.fn();
    const clearTimer = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    vi.stubGlobal("clearTimeout", clearTimer);
    const visibleBatcher = createAgentTextBatcher(vi.fn());
    const hiddenBatcher = createAgentTextBatcher(vi.fn());

    visibleBatcher.push("表示中に受信");
    documentState.hidden = true;
    hiddenBatcher.push("非表示中に受信");
    visibleBatcher.dispose();
    expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(1);
    expect(clearTimer).not.toHaveBeenCalled();

    documentState.hidden = false;
    hiddenBatcher.dispose();
    expect(cancelFrame).toHaveBeenCalledOnce();
    expect(clearTimer).toHaveBeenCalledExactlyOnceWith(1);
  });
});
