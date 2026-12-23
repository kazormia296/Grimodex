import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  SAVE_DEFER_RETRY_MS,
  SILENT_RETRY_WARN_MS,
  createAutoSave,
  flushAllAutoSaves,
  registerAutoSaveForQuiesce,
  hasAnyPendingOrFailedAutoSave,
  AlreadyNotifiedSaveError,
} from "@/hooks/useAutoSave";

vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));

vi.mock("@/lib/a11y/announcer", () => ({
  announce: vi.fn(),
}));

import { toast } from "sonner";
import { announce } from "@/lib/a11y/announcer";
import i18next from "@/lib/i18n";
import { debugLog } from "@/lib/debugLog";
import {
  _resetQuiescenceLeasesForTests,
  canScheduleQuiescenceMutation,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  TimelapseGenesisBarrierError,
  runAfterTimelapseGenesis,
} from "@/features/timelapse/genesisBarrier";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import {
  DocumentMutationLeaseActiveError,
  SaveDeferredError,
} from "@/features/editor/document/saveErrors";

describe("createAutoSave", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetEditorAnalysisSchedulerForTests();
  });

  afterEach(() => {
    _resetQuiescenceLeasesForTests();
    publishCurrentProjectId(null);
    setCurrentWorkspaceIdentity(null);
    _resetEditorAnalysisSchedulerForTests();
    vi.useRealTimers();
  });

  it("does not call save immediately", () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);

    autoSave.schedule();
    expect(saveFn).not.toHaveBeenCalled();
  });

  it("calls save after the debounce delay", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);

    autoSave.schedule();
    vi.advanceTimersByTime(2000);
    await vi.runAllTimersAsync();

    expect(saveFn).toHaveBeenCalledTimes(1);
  });

  it("resets the timer on repeated calls within the delay", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);

    autoSave.schedule();
    vi.advanceTimersByTime(1500);
    autoSave.schedule(); // reset
    vi.advanceTimersByTime(1500);
    // Only 1500ms since last schedule, not yet 2000ms
    expect(saveFn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    await vi.runAllTimersAsync();
    expect(saveFn).toHaveBeenCalledTimes(1);
  });

  it("can be cancelled", () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);

    autoSave.schedule();
    autoSave.cancel();
    vi.advanceTimersByTime(3000);

    expect(saveFn).not.toHaveBeenCalled();
  });

  it("保持の予約は、後の打鍵で通常の予約に戻らず、前倒しは書かずに延期する", async () => {
    const saveFn = vi.fn(async () => {});
    const autoSave = createAutoSave(saveFn, 2000);
    const unregister = registerAutoSaveForQuiesce(autoSave);

    autoSave.schedule("keep");
    autoSave.schedule();
    expect(
      autoSave.prepare(
        () => true,
        () => true,
      ),
    ).toBe("deferred");
    await vi.advanceTimersByTimeAsync(0);
    expect(saveFn).not.toHaveBeenCalled();

    autoSave.cancel();
    unregister();
  });

  it("rejects a new schedule while a destructive lifecycle lease is active", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);
    const lease = acquireQuiescenceLease("workspace-open");

    expect(autoSave.schedule()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(saveFn).not.toHaveBeenCalled();

    lease.release();
    expect(autoSave.schedule()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledOnce();
  });

  it("flushes a preexisting draft through async mutation admission only", async () => {
    publishCurrentProjectId("project-autosave");
    setCurrentWorkspaceIdentity({ path: "/workspace.gdx", openRevision: 1 });
    let persisted = false;
    const saveFn = vi.fn(
      async (options?: { preexistingDraft?: boolean }): Promise<void> => {
        await Promise.resolve();
        await runAfterTimelapseGenesis(
          "project-autosave",
          async () => {
            await Promise.resolve();
            persisted = true;
          },
          options,
        );
      },
    );
    const autoSave = createAutoSave(saveFn, 2_000);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    expect(autoSave.schedule()).toBe(true);
    const lease = acquireQuiescenceLease("workspace-open");

    // The draft was queued before the lease, so strict flush may carry its
    // permit through the coordinator's await/microtask boundary.
    await flushAllAutoSaves({ preexistingDraft: true });

    expect(saveFn).toHaveBeenCalledWith({ preexistingDraft: true });
    expect(persisted).toBe(true);
    expect(canScheduleQuiescenceMutation()).toBe(false);
    expect(autoSave.schedule()).toBe(false);

    lease.release();
    unregister();
  });

  it("pause keeps the queued edit, blocks quiesce, and resume persists it", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    autoSave.pause();
    await vi.advanceTimersByTimeAsync(1000);
    expect(saveFn).not.toHaveBeenCalled();

    await expect(autoSave.flush()).rejects.toThrow(
      "unresolved external edit conflict",
    );
    expect(saveFn).not.toHaveBeenCalled();

    autoSave.resume();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledOnce();
  });

  it("edits scheduled while paused remain queued", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.pause();
    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(saveFn).not.toHaveBeenCalled();

    autoSave.resume();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledOnce();
  });

  it("pause during an in-flight save holds the coalesced rerun", async () => {
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const saveFn = vi
      .fn()
      .mockImplementationOnce(() => first)
      .mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledOnce();

    autoSave.schedule();
    autoSave.pause();
    releaseFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(saveFn).toHaveBeenCalledOnce();
    await expect(autoSave.flush()).rejects.toThrow(
      "unresolved external edit conflict",
    );

    autoSave.resume();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledTimes(2);
  });

  it("flush triggers immediate save and clears pending timer", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);

    autoSave.schedule();
    await autoSave.flush();

    expect(saveFn).toHaveBeenCalledTimes(1);

    // Advancing should not trigger again
    vi.advanceTimersByTime(3000);
    expect(saveFn).toHaveBeenCalledTimes(1);
  });

  it("does not call save on flush if nothing is scheduled", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);

    await autoSave.flush();
    expect(saveFn).not.toHaveBeenCalled();
  });

  it("shows toast on schedule save failure", async () => {
    const saveFn = vi.fn().mockRejectedValue(new Error("disk full"));
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);

    expect(toast.error).toHaveBeenCalledWith(
      "自動保存に失敗しました: disk full",
    );
  });

  it("shows toast and propagates a flush failure", async () => {
    const saveFn = vi.fn().mockRejectedValue(new Error("disk full"));
    const autoSave = createAutoSave(saveFn, 5000);

    autoSave.schedule();
    await expect(autoSave.flush()).rejects.toThrow("disk full");

    expect(toast.error).toHaveBeenCalledWith(
      "自動保存に失敗しました: disk full",
    );
  });

  it("stays silent on ordinary successful saves (no announce)", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);

    expect(saveFn).toHaveBeenCalledTimes(2);
    expect(announce).not.toHaveBeenCalled();
  });

  it("announces once when a save succeeds after a failure", async () => {
    const saveFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(announce).not.toHaveBeenCalled();

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(i18next.t("autoSave.recovered"));

    // Subsequent successes stay silent again.
    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it("announces recovery via flush after a failed scheduled save", async () => {
    const saveFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);

    autoSave.schedule();
    await autoSave.flush();
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it("AlreadyNotifiedSaveError では toast を重ねない (発生源で通知済み)", async () => {
    // 例: snippet の OCC 衝突は snippetStore が editConflict をトースト済み。
    // ここで autoSave.failed を重ねると同一失敗で二重トーストになる。
    const saveFn = vi
      .fn()
      .mockRejectedValueOnce(new AlreadyNotifiedSaveError("snippet conflict"))
      .mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(toast.error).not.toHaveBeenCalled();

    // toast を出さなくても「失敗」としては扱う (dirty 維持は呼び出し側、
    // 回復 announce はここ): 次の成功で recovered を1回読み上げる。
    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(i18next.t("autoSave.recovered"));
  });

  it("flush は in-flight の save 完了を待つ (切替前 quiesce のすり抜け防止)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const saveFn = vi.fn(() => gate);
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500); // runSave 開始 (pending=false, in-flight)
    expect(saveFn).toHaveBeenCalledTimes(1);

    let flushed = false;
    const flushing = autoSave.flush().then(() => {
      flushed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(false); // in-flight 完了までは resolve しない

    release();
    await flushing;
    expect(flushed).toBe(true);
    // pending は無かったので追加の save は走らない
    expect(saveFn).toHaveBeenCalledTimes(1);
  });

  it("in-flight の通常保存が lease 中に拒否されたら permit 付きで一度だけ再試行する", async () => {
    publishCurrentProjectId("project-autosave-race");
    setCurrentWorkspaceIdentity({ path: "/workspace.gdx", openRevision: 1 });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const calls: Array<{ preexistingDraft?: boolean } | undefined> = [];
    let firstError: unknown;
    const saveFn = vi.fn(
      async (options?: { preexistingDraft?: boolean }): Promise<void> => {
        calls.push(options);
        if (calls.length === 1) await firstGate;
        try {
          await runAfterTimelapseGenesis(
            "project-autosave-race",
            async () => {},
            options,
          );
        } catch (error) {
          if (calls.length === 1) firstError = error;
          throw error;
        }
      },
    );
    const autoSave = createAutoSave(saveFn, 500);
    const unregister = registerAutoSaveForQuiesce(autoSave);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledOnce();

    const lease = acquireQuiescenceLease("workspace-open");
    const flushing = flushAllAutoSaves({ preexistingDraft: true });
    releaseFirst();

    await flushing;
    expect(firstError).toBeInstanceOf(TimelapseGenesisBarrierError);
    expect(calls).toEqual([{ background: true }, { preexistingDraft: true }]);

    lease.release();
    expect(autoSave.schedule()).toBe(true);
    await autoSave.flush();
    expect(calls).toHaveLength(3);
    expect(calls[2]).toBeUndefined();
    unregister();
  });

  it("permit 付き再試行の失敗を伝播し、以後の通常保存へ permit を持ち越さない", async () => {
    publishCurrentProjectId("project-autosave-race-failure");
    setCurrentWorkspaceIdentity({ path: "/workspace.gdx", openRevision: 1 });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const calls: Array<{ preexistingDraft?: boolean } | undefined> = [];
    const saveFn = vi.fn(
      async (options?: { preexistingDraft?: boolean }): Promise<void> => {
        calls.push(options);
        if (calls.length === 1) {
          await firstGate;
          await runAfterTimelapseGenesis(
            "project-autosave-race-failure",
            async () => {},
          );
          return;
        }
        if (calls.length === 2) throw new Error("retry failed");
        await runAfterTimelapseGenesis(
          "project-autosave-race-failure",
          async () => {},
          options,
        );
      },
    );
    const autoSave = createAutoSave(saveFn, 500);
    const unregister = registerAutoSaveForQuiesce(autoSave);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledOnce();

    const lease = acquireQuiescenceLease("workspace-open");
    const flushing = flushAllAutoSaves({ preexistingDraft: true });
    releaseFirst();

    await expect(flushing).rejects.toThrow("retry failed");
    expect(calls).toEqual([{ background: true }, { preexistingDraft: true }]);

    lease.release();
    expect(autoSave.schedule()).toBe(true);
    await autoSave.flush();
    expect(calls).toHaveLength(3);
    expect(calls[2]).toBeUndefined();
    unregister();
  });

  it("保存中の再 schedule は並行実行せず、完了後に最新状態を1回保存する", async () => {
    const gates: Array<() => void> = [];
    const saveFn = vi.fn(
      () =>
        new Promise<void>((r) => {
          gates.push(r);
        }),
    );
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500); // run1 開始 (in-flight)
    expect(saveFn).toHaveBeenCalledTimes(1);

    let flushed = false;
    const flushing = autoSave.flush().then(() => {
      flushed = true;
    });
    // run1 中の再武装は rerun request に畳み込み、run2 を並行開始しない。
    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveFn).toHaveBeenCalledTimes(1);

    gates[0](); // run1 完了
    await vi.advanceTimersByTimeAsync(0);
    expect(saveFn).toHaveBeenCalledTimes(2);
    expect(flushed).toBe(false);

    gates[1](); // run2 完了
    await flushing;
    expect(flushed).toBe(true);
  });

  it("T-7: 保存中に打った分の追従保存は即時でなく通常の debounce 間隔を待つ", async () => {
    const gates: Array<() => void> = [];
    const saveFn = vi.fn(
      () =>
        new Promise<void>((r) => {
          gates.push(r);
        }),
    );
    const autoSave = createAutoSave(saveFn, 500);
    const unregister = registerAutoSaveForQuiesce(autoSave);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500); // run1 開始
    expect(saveFn).toHaveBeenCalledTimes(1);

    autoSave.schedule(); // 保存中の入力
    gates[0](); // run1 完了
    await vi.advanceTimersByTimeAsync(0);
    // 即時に背中合わせで走らない。
    expect(saveFn).toHaveBeenCalledTimes(1);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

    await vi.advanceTimersByTimeAsync(499);
    expect(saveFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(saveFn).toHaveBeenCalledTimes(2);
    gates[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    unregister();
  });

  describe("EAR-7／EAR-13：背景の保存だけが受ける「失敗ではない」拒否", () => {
    it("背景の保存に印（background）を付け、flush には付けない", async () => {
      const saveFn = vi.fn().mockResolvedValue(undefined);
      const autoSave = createAutoSave(saveFn, 500);
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);
      expect(saveFn).toHaveBeenLastCalledWith({ background: true });

      autoSave.schedule();
      await autoSave.flush();
      expect(saveFn).toHaveBeenLastCalledWith();
    });

    it("外部置換の lease への入場拒否は toast も失敗の記録も無しに、通常の debounce 間隔で再試行する（dirty 維持）", async () => {
      const saveFn = vi
        .fn()
        .mockRejectedValueOnce(new DocumentMutationLeaseActiveError())
        .mockResolvedValue(undefined);
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);
      expect(saveFn).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
      expect(announce).not.toHaveBeenCalled();
      // 未保存として数え続ける（dirty を消さない）。
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

      await vi.advanceTimersByTimeAsync(499);
      expect(saveFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(saveFn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      expect(toast.error).not.toHaveBeenCalled();
      unregister();
    });

    it("lease が続く間は再試行を繰り返し、上限で諦めず、外れたら保存する", async () => {
      let leased = true;
      const saveFn = vi.fn(async () => {
        if (leased) throw new DocumentMutationLeaseActiveError();
      });
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500 * 30);
      expect(saveFn.mock.calls.length).toBeGreaterThan(25);
      expect(toast.error).not.toHaveBeenCalled();
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

      leased = false;
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(0);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      unregister();
    });

    it("EAR-22 lease の silent retry が SILENT_RETRY_WARN_MS 続いたら診断を 1 回だけ出す（本文なし・止めない）。保存できたら数え直す", async () => {
      let leased = true;
      const saveFn = vi.fn(async () => {
        if (leased) throw new DocumentMutationLeaseActiveError();
      });
      const warn = vi
        .spyOn(debugLog, "warn")
        .mockImplementation(() => undefined);
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(SILENT_RETRY_WARN_MS - 600);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(SILENT_RETRY_WARN_MS * 3);
      expect(warn).toHaveBeenCalledTimes(1);
      const detail = warn.mock.calls[0]?.[2] as {
        fields: Record<string, unknown>;
      };
      expect(detail.fields.operation).toBe("lease-retry");
      expect(Object.keys(detail.fields).sort()).toEqual([
        "count",
        "elapsedMs",
        "operation",
      ]);
      expect(toast.error).not.toHaveBeenCalled();

      // 保存できたら数え直す：次の連続でまた 1 回出る。
      leased = false;
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(0);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      leased = true;
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(SILENT_RETRY_WARN_MS * 2);
      expect(warn).toHaveBeenCalledTimes(2);
      warn.mockRestore();
      unregister();
    });

    it("EAR-22 延期（SaveDeferredError）が続いても同じ閾値で 1 回だけ診断を出し、延期は止めない", async () => {
      let deferred = true;
      const saveFn = vi.fn(async () => {
        if (deferred) throw new SaveDeferredError();
      });
      const warn = vi
        .spyOn(debugLog, "warn")
        .mockImplementation(() => undefined);
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(SILENT_RETRY_WARN_MS + 5000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(
        (warn.mock.calls[0]?.[2] as { fields: Record<string, unknown> }).fields
          .operation,
      ).toBe("save-defer");
      expect(saveFn.mock.calls.length).toBeGreaterThan(30);

      deferred = false;
      await vi.advanceTimersByTimeAsync(SAVE_DEFER_RETRY_MS);
      await vi.advanceTimersByTimeAsync(0);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      warn.mockRestore();
      unregister();
    });

    it("EAR-22 閾値に届かない短い延期は診断を出さない", async () => {
      const saveFn = vi
        .fn()
        .mockRejectedValueOnce(new SaveDeferredError())
        .mockResolvedValue(undefined);
      const warn = vi
        .spyOn(debugLog, "warn")
        .mockImplementation(() => undefined);
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(5000);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
      unregister();
    });

    it("flush では従来どおり throw し、toast と失敗の記録を残す", async () => {
      const saveFn = vi
        .fn()
        .mockRejectedValue(new DocumentMutationLeaseActiveError());
      const autoSave = createAutoSave(saveFn, 500);
      autoSave.schedule();
      await expect(autoSave.flush()).rejects.toBeInstanceOf(
        DocumentMutationLeaseActiveError,
      );
      expect(toast.error).toHaveBeenCalledTimes(1);
    });

    it("延期（SaveDeferredError）は toast も失敗の記録も無しに、短い間隔で張り直し、通常の debounce は使わない", async () => {
      const saveFn = vi
        .fn()
        .mockRejectedValueOnce(new SaveDeferredError())
        .mockRejectedValueOnce(new SaveDeferredError())
        .mockResolvedValue(undefined);
      const autoSave = createAutoSave(saveFn, 5000);
      const unregister = registerAutoSaveForQuiesce(autoSave);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(5000);
      expect(saveFn).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

      await vi.advanceTimersByTimeAsync(SAVE_DEFER_RETRY_MS - 1);
      expect(saveFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(saveFn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(SAVE_DEFER_RETRY_MS);
      expect(saveFn).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(0);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      expect(toast.error).not.toHaveBeenCalled();
      unregister();
    });

    it("延期の間に打てば、次の試行は通常の debounce（延期の間隔を持ち越さない）", async () => {
      const saveFn = vi
        .fn()
        .mockRejectedValueOnce(new SaveDeferredError())
        .mockResolvedValue(undefined);
      const autoSave = createAutoSave(saveFn, 2000);
      const unregister = registerAutoSaveForQuiesce(autoSave);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(2000);
      expect(saveFn).toHaveBeenCalledTimes(1);
      autoSave.schedule(); // 延期の間に打つ
      await vi.advanceTimersByTimeAsync(SAVE_DEFER_RETRY_MS);
      expect(saveFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000 - SAVE_DEFER_RETRY_MS);
      expect(saveFn).toHaveBeenCalledTimes(2);
      unregister();
    });

    it("延期された保存の最中に cancel された draft は、延期の再試行で蘇らない", async () => {
      let release!: () => void;
      const saveFn = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            release = () => reject(new SaveDeferredError());
          }),
      );
      const autoSave = createAutoSave(saveFn, 500);
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);
      expect(saveFn).toHaveBeenCalledTimes(1);
      autoSave.cancel();
      release();
      await vi.advanceTimersByTimeAsync(5000);
      expect(saveFn).toHaveBeenCalledTimes(1);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    });

    it("flush は延期の印を受けても背景の延期にせず、flush 自身の drain で保存し切る", async () => {
      const saveFn = vi
        .fn()
        .mockRejectedValueOnce(new SaveDeferredError())
        .mockResolvedValue(undefined);
      const autoSave = createAutoSave(saveFn, 500);
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500); // 背景の保存が延期される
      expect(saveFn).toHaveBeenCalledTimes(1);
      await autoSave.flush(); // flush は即時に保存する
      expect(saveFn).toHaveBeenCalledTimes(2);
      expect(saveFn).toHaveBeenLastCalledWith();
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    });

    it("前倒しの印が無い canSave 付き flush は、保存中に打っても延期の張り直しを短い間隔にする", async () => {
      const saveFn = vi.fn(async () => {});
      const autoSave = createAutoSave(saveFn, 2000);
      saveFn.mockImplementationOnce(async () => {
        autoSave.schedule(); // 保存中の打鍵
        throw new SaveDeferredError();
      });

      autoSave.schedule();
      await autoSave.flush({
        editorStaysOpen: true,
        canSaveBeforeInlineAi: () => true,
      });
      expect(saveFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SAVE_DEFER_RETRY_MS);
      expect(saveFn).toHaveBeenCalledTimes(2);
      autoSave.cancel();
    });
  });

  it("T-7: 保存の所要より短い間隔の連続入力でも保存は背中合わせにならず、20 回の cap に当たらない", async () => {
    const warnSpy = vi.spyOn(debugLog, "warn");
    const saveDurationMs = 300;
    const saveFn = vi.fn(
      () => new Promise<void>((r) => setTimeout(r, saveDurationMs)),
    );
    const autoSave = createAutoSave(saveFn, 500);
    const unregister = registerAutoSaveForQuiesce(autoSave);

    // 100 ms ごとに 10 秒間打ち続ける。
    autoSave.schedule();
    for (let t = 0; t < 10_000; t += 100) {
      await vi.advanceTimersByTimeAsync(100);
      autoSave.schedule();
    }
    // 毎回の保存が 100 ms ごとの入力に即追従すると約 25 回に達するが、
    // debounce（500 ms）を挟むため保存の間隔は所要 300 ms ＋ 500 ms 以上になる。
    expect(saveFn.mock.calls.length).toBeLessThanOrEqual(
      Math.ceil(10_000 / (saveDurationMs + 500)) + 1,
    );
    expect(warnSpy).not.toHaveBeenCalledWith(
      "AutoSave",
      expect.stringContaining("run cap"),
    );
    expect(toast.error).not.toHaveBeenCalled();

    // 打つのを止めると最後の入力が保存される。
    const before = saveFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500 + saveDurationMs + 500);
    expect(saveFn.mock.calls.length).toBeGreaterThan(before - 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    unregister();
  });

  it("T-7: 保存中に打った後の明示 flush は追従を即時に反復して保存し切る", async () => {
    const gates: Array<() => void> = [];
    const saveFn = vi.fn(
      () =>
        new Promise<void>((r) => {
          gates.push(r);
        }),
    );
    const autoSave = createAutoSave(saveFn, 5000);
    const unregister = registerAutoSaveForQuiesce(autoSave);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(5000); // background run1（in-flight）
    expect(saveFn).toHaveBeenCalledTimes(1);

    autoSave.schedule(); // 保存中の入力
    let flushed = false;
    const flushing = autoSave.flush().then(() => {
      flushed = true;
    });
    gates[0]();
    // background の drain が pending を残して戻っても、flush は debounce を
    // 待たず即時に追従保存へ進む（閉じる・切替で窓内の入力を失わない）。
    await vi.advanceTimersByTimeAsync(0);
    expect(saveFn).toHaveBeenCalledTimes(2);
    expect(flushed).toBe(false);
    gates[1]();
    await flushing;
    expect(flushed).toBe(true);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    unregister();
  });

  it("T-7: flush 自身の drain は background の debounce と別に即時で反復する", async () => {
    const holder: { schedule?: () => void } = {};
    let calls = 0;
    const saveFn = vi.fn(async () => {
      calls++;
      if (calls < 3) holder.schedule?.();
    });
    const autoSave = createAutoSave(saveFn, 5000);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    holder.schedule = () => void autoSave.schedule();

    autoSave.schedule();
    await autoSave.flush();
    expect(saveFn).toHaveBeenCalledTimes(3);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    unregister();
  });

  describe("EAR-25 editor を閉じない flush（手動保存）は追従を通常の debounce に戻す", () => {
    it("打ち続ける間の flush は 1 回保存して返り、追従は即時に反復せず、debounce の後に保存される（cap に当たらない）", async () => {
      const warnSpy = vi.spyOn(debugLog, "warn");
      const holder: { schedule?: () => void } = {};
      // 保存の間に必ず打たれる（持続タイピング）。
      const saveFn = vi.fn(async () => {
        holder.schedule?.();
      });
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      holder.schedule = () => void autoSave.schedule();

      autoSave.schedule();
      await expect(
        autoSave.flush({ editorStaysOpen: true }),
      ).resolves.toBeUndefined();
      // 1 回だけ保存して返る（即時に 20 回反復して throw しない）。
      expect(saveFn).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.some(([, msg]) => String(msg).includes("cap")),
      ).toBe(false);
      // 窓内の入力は未保存として残り、debounce の timer が張られている。
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
      await vi.advanceTimersByTimeAsync(499);
      expect(saveFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(saveFn).toHaveBeenCalledTimes(2);

      autoSave.cancel();
      unregister();
      warnSpy.mockRestore();
    });

    it("保存中の入力が無ければ、従来どおり未保存は残らない", async () => {
      const saveFn = vi.fn(async () => {});
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      autoSave.schedule();
      await autoSave.flush({ editorStaysOpen: true });
      expect(saveFn).toHaveBeenCalledTimes(1);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      unregister();
    });

    it("background の保存が走っている間の flush は、その完了を待ってから pending を 1 回保存して返る", async () => {
      const gates: Array<() => void> = [];
      const saveFn = vi.fn(
        () =>
          new Promise<void>((r) => {
            gates.push(r);
          }),
      );
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);
      expect(saveFn).toHaveBeenCalledTimes(1);
      autoSave.schedule(); // 保存中の入力
      let flushed = false;
      const flushing = autoSave
        .flush({ editorStaysOpen: true })
        .then(() => (flushed = true));
      gates[0]!();
      await vi.advanceTimersByTimeAsync(0);
      // その入力は flush 自身が 1 回で保存する。
      expect(saveFn).toHaveBeenCalledTimes(2);
      gates[1]!();
      await flushing;
      expect(flushed).toBe(true);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      unregister();
    });

    it("衝突で pause 中なら、従来どおり失敗を伝える（黙って返らない）", async () => {
      const saveFn = vi.fn(async () => {});
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      autoSave.schedule();
      autoSave.pause();
      await expect(autoSave.flush({ editorStaysOpen: true })).rejects.toThrow(
        "paused",
      );
      expect(saveFn).not.toHaveBeenCalled();
      autoSave.cancel();
      unregister();
    });
  });

  it("flush の drain が上限に達したら reject して quiesce 失敗を伝える", async () => {
    const warnSpy = vi.spyOn(debugLog, "warn");
    // save のたびに schedule を再誘発する病的ケース (持続タイピング相当)
    const holder: { schedule?: () => void } = {};
    const saveFn = vi.fn(async () => {
      holder.schedule?.();
    });
    const autoSave = createAutoSave(saveFn, 500);
    holder.schedule = autoSave.schedule;

    autoSave.schedule();
    await expect(autoSave.flush()).rejects.toThrow(
      "AutoSave queue did not reach quiescence",
    );

    expect(saveFn.mock.calls.length).toBeLessThanOrEqual(21);
    expect(
      warnSpy.mock.calls.some(
        ([tag, msg]) => tag === "AutoSave" && String(msg).includes("cap"),
      ),
    ).toBe(true);

    autoSave.cancel();
    warnSpy.mockRestore();
  });

  it("setDelay は待機中の debounce を新しい遅延で再武装する", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(100);
    autoSave.setDelay(250);

    await vi.advanceTimersByTimeAsync(249);
    expect(saveFn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(saveFn).toHaveBeenCalledOnce();
  });

  it("WORKSPACE_SWITCHING 拒否は i18n 済みの切替中文言で toast する", async () => {
    const saveFn = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            "workspace is switching; DB access is temporarily rejected",
          ),
          { code: "WORKSPACE_SWITCHING" },
        ),
      );
    const autoSave = createAutoSave(saveFn, 500);

    autoSave.schedule();
    await vi.advanceTimersByTimeAsync(500);

    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("autoSave.workspaceSwitching"),
    );
  });

  describe("WORKSPACE_QUARANTINED 拒否 (PUB-G #36)", () => {
    const quarantined = () =>
      Object.assign(
        new Error(
          "WORKSPACE_QUARANTINED: workspace is quarantined; DB access is rejected until restart",
        ),
        { code: "WORKSPACE_QUARANTINED" },
      );

    it("切替とは別の文言で toast し、切替の文言は出さない", async () => {
      const saveFn = vi.fn().mockRejectedValue(quarantined());
      const autoSave = createAutoSave(saveFn, 500);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);

      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(
        i18next.t("autoSave.workspaceQuarantined"),
        expect.objectContaining({ duration: Infinity }),
      );
      expect(toast.error).not.toHaveBeenCalledWith(
        i18next.t("autoSave.workspaceSwitching"),
      );
    });

    it("自動の再試行を止める: timer も次の schedule も saveFn を再び呼ばない", async () => {
      const saveFn = vi.fn().mockRejectedValue(quarantined());
      const autoSave = createAutoSave(saveFn, 500);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);
      expect(saveFn).toHaveBeenCalledTimes(1);

      // Typing again must not re-arm a save against the fence.
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(saveFn).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledTimes(1);
    });

    it("未保存として数え続け、flush は保存を試みず元の拒否を伝える", async () => {
      const saveFn = vi.fn().mockRejectedValue(quarantined());
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      try {
        autoSave.schedule();
        await vi.advanceTimersByTimeAsync(500);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

        await expect(autoSave.flush()).rejects.toMatchObject({
          code: "WORKSPACE_QUARANTINED",
        });
        expect(saveFn).toHaveBeenCalledTimes(1);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

        // Explicit discard is the only way out and clears the latch.
        autoSave.cancel();
        expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      } finally {
        unregister();
      }
    });
  });

  describe("store 経由の quarantine（AlreadyNotifiedSaveError の cause。PUB-G #36 の引継ぎ）", () => {
    const notifiedQuarantine = () =>
      new AlreadyNotifiedSaveError("codex save not persisted: codex-1", {
        cause: Object.assign(new Error("WORKSPACE_QUARANTINED: fenced"), {
          code: "WORKSPACE_QUARANTINED",
        }),
      });

    it("sticky の案内を 1 回出し、汎用の失敗 toast は出さない", async () => {
      const saveFn = vi.fn().mockRejectedValue(notifiedQuarantine());
      const autoSave = createAutoSave(saveFn, 500);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);

      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(
        i18next.t("autoSave.workspaceQuarantined"),
        expect.objectContaining({
          id: "autosave-workspace-quarantined",
          duration: Infinity,
        }),
      );
    });

    it("再試行を止め、未保存として数え、flush は元の拒否を伝える", async () => {
      const saveFn = vi.fn().mockRejectedValue(notifiedQuarantine());
      const autoSave = createAutoSave(saveFn, 500);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      try {
        autoSave.schedule();
        await vi.advanceTimersByTimeAsync(500);
        autoSave.schedule();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(saveFn).toHaveBeenCalledTimes(1);
        expect(toast.error).toHaveBeenCalledTimes(1);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

        await expect(autoSave.flush()).rejects.toBeInstanceOf(
          AlreadyNotifiedSaveError,
        );
        expect(saveFn).toHaveBeenCalledTimes(1);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

        autoSave.cancel();
        expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      } finally {
        unregister();
      }
    });

    it("quarantine 以外の AlreadyNotifiedSaveError は従来どおり toast を出さず、再試行も止めない", async () => {
      const saveFn = vi
        .fn()
        .mockRejectedValueOnce(
          new AlreadyNotifiedSaveError("not persisted", {
            cause: new Error("boom"),
          }),
        )
        .mockResolvedValue(undefined);
      const autoSave = createAutoSave(saveFn, 500);

      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(500);
      expect(toast.error).not.toHaveBeenCalled();

      await autoSave.flush();
      expect(saveFn).toHaveBeenCalledTimes(2);
    });
  });

  it("未保存が無ければ hasAnyPendingOrFailedAutoSave は false", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 500);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    try {
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      autoSave.schedule();
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    } finally {
      unregister();
    }
  });

  it("前倒しの結果の口は、その前倒しの保存だけに渡る", async () => {
    const saveFn = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new SaveDeferredError());
    const autoSave = createAutoSave(saveFn, 2000);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    const reportPersisted = vi.fn();
    try {
      autoSave.schedule();
      const prepared = autoSave.prepare(
        () => true,
        () => true,
        reportPersisted,
      );
      expect(await prepared).toBe("deferred");
      await vi.advanceTimersByTimeAsync(SAVE_DEFER_RETRY_MS);
      expect(saveFn.mock.calls).toStrictEqual([
        [
          {
            background: true,
            canSaveBeforeInlineAi: expect.any(Function),
            reportPersisted,
          },
        ],
        [{ background: true }],
      ]);
    } finally {
      unregister();
    }
  });

  it("走っている保存に合流した前倒しは、その保存に口を渡さない", async () => {
    let dirty = true;
    const saveFn = vi.fn(async () => {
      dirty = false;
    });
    const autoSave = createAutoSave(saveFn, 2000);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    const reportPersisted = vi.fn();
    try {
      autoSave.schedule();
      const isDirty = () => dirty;
      const canSave = () => true;
      const first = autoSave.prepare(isDirty, canSave);
      const joined = autoSave.prepare(isDirty, canSave, reportPersisted);
      expect(await Promise.all([first, joined])).toEqual(["done", "done"]);
      expect(saveFn.mock.calls).toStrictEqual([
        [{ background: true, canSaveBeforeInlineAi: expect.any(Function) }],
      ]);
    } finally {
      unregister();
    }
  });

  it("口を渡さない前倒し・予約・flush の option は今の形のまま", async () => {
    let dirty = true;
    const saveFn = vi.fn(async () => {
      dirty = false;
    });
    const autoSave = createAutoSave(saveFn, 2000);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    try {
      autoSave.schedule();
      await autoSave.prepare(
        () => dirty,
        () => true,
      );
      autoSave.schedule();
      await vi.advanceTimersByTimeAsync(2000);
      autoSave.schedule();
      await autoSave.flush();
      expect(saveFn.mock.calls).toStrictEqual([
        [{ background: true, canSaveBeforeInlineAi: expect.any(Function) }],
        [{ background: true }],
        [],
      ]);
    } finally {
      unregister();
    }
  });
});

describe("flushAllAutoSaves (workspace 切替前 quiesce)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetEditorAnalysisSchedulerForTests();
  });

  afterEach(() => {
    _resetEditorAnalysisSchedulerForTests();
    vi.useRealTimers();
  });

  it("登録済みインスタンスの pending save をすべて flush する", async () => {
    const saveA = vi.fn().mockResolvedValue(undefined);
    const saveB = vi.fn().mockResolvedValue(undefined);
    const a = createAutoSave(saveA, 2000);
    const b = createAutoSave(saveB, 2000);
    const unregisterA = registerAutoSaveForQuiesce(a);
    const unregisterB = registerAutoSaveForQuiesce(b);

    a.schedule();
    b.schedule();
    await flushAllAutoSaves();

    expect(saveA).toHaveBeenCalledTimes(1);
    expect(saveB).toHaveBeenCalledTimes(1);

    unregisterA();
    unregisterB();
  });

  it("登録解除後のインスタンスは flush されない", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    unregister();

    autoSave.schedule();
    await flushAllAutoSaves();
    expect(saveFn).not.toHaveBeenCalled();

    autoSave.cancel();
  });

  it("同じinstanceの重複登録は片方のcleanupで失われない", async () => {
    const saveFn = vi.fn().mockResolvedValue(undefined);
    const autoSave = createAutoSave(saveFn, 2000);
    const unregisterA = registerAutoSaveForQuiesce(autoSave);
    const unregisterB = registerAutoSaveForQuiesce(autoSave);
    unregisterA();

    autoSave.schedule();
    await flushAllAutoSaves();
    expect(saveFn).toHaveBeenCalledOnce();

    unregisterB();
  });

  it("1件でも save に失敗したら reject して切替元へ伝える", async () => {
    const saveFn = vi.fn().mockRejectedValue(new Error("switching"));
    const autoSave = createAutoSave(saveFn, 2000);
    const unregister = registerAutoSaveForQuiesce(autoSave);

    autoSave.schedule();
    await expect(flushAllAutoSaves()).rejects.toThrow("switching");
    expect(saveFn).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalled();

    unregister();
  });

  it("失敗があっても全instanceのsettleを待ってからrejectする", async () => {
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failed = createAutoSave(
      vi.fn().mockRejectedValue(new Error("disk full")),
      2000,
    );
    const slowSave = vi.fn(() => delayed);
    const slow = createAutoSave(slowSave, 2000);
    const unregisterFailed = registerAutoSaveForQuiesce(failed);
    const unregisterSlow = registerAutoSaveForQuiesce(slow);
    failed.schedule();
    slow.schedule();

    let settled = false;
    const quiesce = flushAllAutoSaves().finally(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(slowSave).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    release();
    await expect(quiesce).rejects.toThrow("disk full");

    unregisterFailed();
    unregisterSlow();
  });
});
