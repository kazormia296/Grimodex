import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CloseRequest } from "../shared/ipcContract.js";
import {
  CLOSE_VETO_TIMEOUT_MS,
  createCloseVetoController,
  type CloseVetoHooks,
} from "./windowChrome.js";

function setup() {
  const cancelled = vi.fn();
  const canIssue = vi.fn(() => true);
  const confirm = vi.fn(async () => false);
  const requestClose = vi.fn<(request: CloseRequest) => void>();
  const issue = vi.fn();
  const controller = createCloseVetoController({
    cancelled,
    canIssue,
    confirm,
    requestClose,
    issue,
  });
  controller.setHandlerRegistered(true);
  const reply = (veto = false) =>
    controller.onReply({ ...requestClose.mock.calls.at(-1)![0], veto });
  function issueClose() {
    controller.onCloseEvent();
    reply();
    reply();
    const { requestId } = requestClose.mock.calls[0][0];
    controller.control({ requestId, phase: "continue", discard: false });
    reply();
    expect(issue).toHaveBeenCalledExactlyOnceWith("close");
  }
  return {
    controller,
    cancelled,
    canIssue,
    confirm,
    requestClose,
    issue,
    reply,
    issueClose,
  };
}

describe("閉じる試行を捨てたときの通知", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    "拒否",
    "renderer の取消し",
    "待つ",
    "担当の交替",
    "移動",
    "dispose",
  ])("%s で一度だけ通知する", async (reason) => {
    const { controller, cancelled, reply, requestClose } = setup();
    controller.onCloseEvent();
    const { requestId } = requestClose.mock.calls[0][0];
    switch (reason) {
      case "拒否":
        reply(true);
        break;
      case "renderer の取消し":
        controller.control({ requestId, phase: "cancel" });
        break;
      case "待つ":
        await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);
        break;
      case "担当の交替":
        controller.setHandlerRegistered(true);
        break;
      case "移動":
        controller.navigating();
        break;
      case "dispose":
        controller.dispose();
        break;
    }
    expect(controller.pending()).toBe(false);
    controller.cancel();
    controller.dispose();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("文書に要求できなかった窓が復帰したら通知する", () => {
    const { controller, cancelled, canIssue } = setup();
    canIssue.mockReturnValue(false);
    controller.onCloseEvent();
    controller.stoppedLoading();
    expect(cancelled).not.toHaveBeenCalled();
    canIssue.mockReturnValue(true);
    controller.stoppedLoading();
    expect(controller.pending()).toBe(false);
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("試行がなければ通知しない", () => {
    const { controller, cancelled } = setup();
    controller.cancel();
    controller.stoppedLoading();
    controller.dispose();
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("発行した close が通過しなければ通知する", () => {
    const { issueClose, cancelled } = setup();
    issueClose();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it.each(["will-prevent-unload", "待つ", "closed"])(
    "close 通過後の %s",
    async (reason) => {
      const { controller, issue, issueClose, cancelled, confirm } = setup();
      issue.mockImplementation(() => controller.onCloseEvent());
      issueClose();
      expect(cancelled).not.toHaveBeenCalled();
      if (reason === "will-prevent-unload") {
        controller.cancel();
        expect(cancelled).toHaveBeenCalledOnce();
        return;
      }
      if (reason === "待つ") {
        controller.onCloseEvent();
        await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);
        expect(confirm).toHaveBeenCalledOnce();
        expect(controller.pending()).toBe(true);
      }
      controller.dispose();
      expect(cancelled).not.toHaveBeenCalled();
    },
  );

  it("通知が例外でも本人に取消しを返し、次の試行を受け付ける", () => {
    const { controller, cancelled, requestClose, reply } = setup();
    cancelled.mockImplementation(() => {
      throw new Error("cancelled");
    });
    controller.onCloseEvent();
    reply(true);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(requestClose).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "cancel" }),
    );
    controller.onCloseEvent();
    expect(requestClose).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "request" }),
    );
  });
});

describe("答えを受けた確認窓は abort しない", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setupDialog(answer: () => Promise<boolean>) {
    const signals: AbortSignal[] = [];
    const confirm = vi.fn<CloseVetoHooks["confirm"]>((signal) => {
      signals.push(signal);
      return answer();
    });
    const canIssue = vi.fn(() => true);
    const requestClose = vi.fn<(request: CloseRequest) => void>();
    const issue = vi.fn<CloseVetoHooks["issue"]>();
    const mark = vi.fn<NonNullable<CloseVetoHooks["mark"]>>();
    const controller = createCloseVetoController({
      canIssue,
      confirm,
      requestClose,
      issue,
      mark,
    });
    controller.setHandlerRegistered(true);
    const reply = () =>
      controller.onReply({
        ...requestClose.mock.calls.at(-1)![0],
        veto: false,
      });
    return {
      controller,
      signals,
      canIssue,
      requestClose,
      issue,
      mark,
      reply,
    };
  }

  it.each(["閉じるのをやめる", "確認窓を出せない", "閉じる操作を発行できない"])(
    "%s",
    async (answer) => {
      const { controller, signals, canIssue, issue } = setupDialog(async () => {
        if (answer === "確認窓を出せない") throw new Error("unavailable");
        if (answer !== "閉じる操作を発行できない") return false;
        canIssue.mockReturnValue(false);
        return true;
      });
      controller.onCloseEvent();
      await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);

      expect(controller.pending()).toBe(false);
      expect(issue).not.toHaveBeenCalled();
      expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    },
  );

  it("発行済みの閉じ直しで、保存を待たずに閉じる", async () => {
    const { controller, signals, requestClose, issue, mark, reply } =
      setupDialog(async () => true);
    issue.mockImplementation((action) => {
      // 通過の close は受けるが閉じ終わらない。force は窓の破棄で dispose に至る。
      if (action === "close") controller.onCloseEvent();
      else controller.dispose();
    });
    controller.onCloseEvent();
    reply();
    reply();
    const { requestId } = requestClose.mock.calls[0][0];
    controller.control({ requestId, phase: "continue", discard: false });
    reply();
    controller.onCloseEvent();
    await vi.advanceTimersByTimeAsync(CLOSE_VETO_TIMEOUT_MS);

    expect(issue.mock.calls).toEqual([["close"], ["force"]]);
    // 発行済みの確認窓も、開いた印を 1 つ出す。
    expect(
      mark.mock.calls.filter(([{ event }]) => event === "dialog-open"),
    ).toHaveLength(1);
    expect(controller.pending()).toBe(false);
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
  });
});
