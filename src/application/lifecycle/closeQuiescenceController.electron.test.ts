import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloseRequest } from "@/types/grimodex-bridge.d.ts";
import { createCloseQuiescenceController } from "./closeQuiescenceController";
import {
  canScheduleQuiescenceMutation,
  isRendererTeardownStarted,
  _resetQuiescenceLeasesForTests,
} from "./quiescenceLease";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { flushStrictQuiescence } from "./quiescenceCoordinator";
import { registerQuiescenceParticipant } from "./quiescenceParticipants";
import { getQuiescenceDiagnostics } from "./quiescenceDiagnostics";

function setup(flush: typeof flushStrictQuiescence = vi.fn(async () => {})) {
  const close = vi.fn(async () => {});
  const discard = vi.fn();
  const onFailure = vi.fn();
  const veto = vi.fn(() => false);
  let revision = 0;
  const controller = createCloseQuiescenceController({
    flush,
    close,
    discard,
    onFailure,
    hasImmediateVeto: veto,
    capture: () => {
      const selected = revision;
      return () => revision === selected;
    },
  });
  function send(phase: CloseRequest["phase"], requestId = 1, discard = false) {
    const preventDefault = vi.fn();
    const request =
      phase === "final" ? { phase, requestId, discard } : { phase, requestId };
    controller.handleCloseRequest({ request, preventDefault });
    return preventDefault.mock.calls.length > 0;
  }
  return {
    controller,
    send,
    flush,
    close,
    discard,
    onFailure,
    veto,
    change: () => revision++,
  };
}

afterEach(_resetQuiescenceLeasesForTests);

describe("Electron: 同じ文書の終了番号", () => {
  it("取消が先着した番号や要求のみで静止しない。保存成功後も失効までは封鎖", async () => {
    const { send, close, flush } = setup();
    send("cancel");
    send("request");
    send("continue");
    send("request", 2);
    await Promise.resolve();
    expect(canScheduleQuiescenceMutation()).toBe(true);
    expect(flush).not.toHaveBeenCalled();
    send("continue", 2);
    await vi.waitFor(() =>
      expect(close).toHaveBeenCalledWith({
        requestId: 2,
        phase: "continue",
        discard: false,
      }),
    );
    expect(send("final", 1)).toBe(true);
    expect(send("final", 2, true)).toBe(true);
    expect(send("final", 2)).toBe(false);
    expect(send("final", 2)).toBe(true);
    expect(canScheduleQuiescenceMutation()).toBe(false);
    expect(isRendererTeardownStarted()).toBe(false);
    send("cancel", 2);
    expect(canScheduleQuiescenceMutation()).toBe(true);
  });

  it("未保存投影のない参加者でも破棄選択中は再読込を許さない", async () => {
    const { controller, send, onFailure } = setup(
      vi.fn(async () => {
        throw Error();
      }),
    );
    send("request");
    send("continue");
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
    controller.discardAndClose();
    expect(controller.isDiscarding()).toBe(true);
    send("cancel");
    expect(controller.isDiscarding()).toBe(false);
  });

  it.each(["成功", "稿交替", "AI", "取消"])(
    "保存失敗後の明示破棄: %s。離脱許可も先消しもなし",
    async (interruption) => {
      const { controller, send, close, discard, onFailure, change, veto } =
        setup(
          vi.fn(async () => {
            throw Error();
          }),
        );
      send("request");
      send("continue");
      await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
      controller.discardAndClose();
      await vi.waitFor(() =>
        expect(close).toHaveBeenCalledWith({
          requestId: 1,
          phase: "continue",
          discard: true,
        }),
      );
      if (interruption === "稿交替") change();
      if (interruption === "AI") veto.mockReturnValue(true);
      if (interruption === "取消") controller.cancel();
      expect(send("final", 1, true)).toBe(interruption !== "成功");
      expect(controller.allowDiscardUnload()).toBe(false);
      controller.commitDiscardOnPageHide();
      expect(discard).not.toHaveBeenCalled();
      send("cancel");
      expect(canScheduleQuiescenceMutation()).toBe(true);
      expect(isRendererTeardownStarted()).toBe(false);
    },
  );

  it("再試行が AI に拒否されたら元番号と封鎖を解く。拒否のなかった再試行は元番号を使う", async () => {
    for (const blocked of [true, false]) {
      const { controller, send, onFailure, veto, close } = setup(
        vi.fn(async () => {}).mockRejectedValueOnce(Error()),
      );
      send("request");
      send("continue");
      await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
      veto.mockReturnValue(blocked);
      controller.retry();
      await vi.waitFor(() =>
        expect(close).toHaveBeenCalledExactlyOnceWith(
          blocked
            ? { requestId: 1, phase: "cancel" }
            : { requestId: 1, phase: "continue", discard: false },
        ),
      );
      expect(canScheduleQuiescenceMutation()).toBe(blocked);
      send("cancel");
    }
  });

  it.each(["続行", "取消", "取消後の失敗"])(
    "autosave 中の%s: 打ち始めた欄を取消済みの次段が確定しない",
    async (mode) => {
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const save = vi.fn(async () => {
        await gate;
        if (mode === "取消後の失敗") throw Error("late failure");
      });
      const unregister = registerQuiescenceProvider({
        id: createQuiescenceProviderId("close-test-autosave"),
        stage: "autosave",
        flush: save,
      });
      const strict = vi.fn(flushStrictQuiescence);
      const { send, close, onFailure } = setup(strict);
      let editing: boolean;
      const commit = vi.fn(async () => {
        editing = false;
      });
      const mark = vi.spyOn(performance, "mark");
      let stopEditing: (() => void) | undefined;
      try {
        send("request");
        send("continue");
        await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
        if (mode !== "続行") {
          send("cancel");
          expect(canScheduleQuiescenceMutation()).toBe(true);
        }
        editing = true;
        stopEditing = registerQuiescenceParticipant({
          id: "title",
          flush: commit,
        });
        finish();
        const result = strict.mock.results[0].value;
        if (mode === "続行") await result;
        else await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(mark).not.toHaveBeenCalledWith(
          "grimodex.quiescence.autosave.failed",
        );
        expect(mark).not.toHaveBeenCalledWith("grimodex.quiescence.failed");
        expect(editing).toBe(mode !== "続行");
        expect(commit).toHaveBeenCalledTimes(mode === "続行" ? 1 : 0);
        expect(close).toHaveBeenCalledTimes(mode === "続行" ? 1 : 0);
        expect(onFailure).not.toHaveBeenCalled();
        expect(getQuiescenceDiagnostics()).toEqual([]);
      } finally {
        mark.mockRestore();
        finish();
        send("cancel");
        stopEditing?.();
        unregister();
      }
    },
  );

  it("保存中の待つ→再試行中の旧保存完了と旧取消では新しい静止を解かない", async () => {
    let finish!: () => void;
    const saved = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { send, close, flush } = setup(
      vi.fn(async () => {}).mockReturnValueOnce(saved),
    );
    send("request");
    send("continue");
    await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
    send("cancel");
    send("request", 2);
    send("continue", 2);
    finish();
    send("cancel");
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(close).toHaveBeenCalledWith({
      phase: "continue",
      requestId: 2,
      discard: false,
    });
    expect(canScheduleQuiescenceMutation()).toBe(false);
  });
});
