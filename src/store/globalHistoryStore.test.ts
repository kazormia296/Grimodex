import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import i18next from "i18next";
import { toast } from "sonner";
import {
  acquireHistoryReplayHold,
  useGlobalHistoryStore,
  setHistoryDropHandler,
  setHistoryReplayGuard,
  setUndoConflictHandler,
  type HistoryCommand,
} from "./globalHistoryStore";
import { PhaseVersionConflictError } from "@/features/codex/phaseOcc";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { flushQuiescenceProviderStage } from "@/lib/quiescenceProviders";
import { IpcInvokeError } from "@/lib/tauri";
import {
  __resetChatNavigationGuardForTests,
  setChatNavigationBlocker,
} from "@/lib/chatNavigationGuard";

describe("useGlobalHistoryStore", () => {
  beforeEach(() => {
    _resetQuiescenceLeasesForTests();
    __resetChatNavigationGuardForTests();
    useGlobalHistoryStore.getState().clear();
  });

  afterEach(() => {
    __resetChatNavigationGuardForTests();
    _resetQuiescenceLeasesForTests();
  });

  it("starts empty with canUndo / canRedo false", () => {
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(false);
    expect(s.isReplaying).toBe(false);
  });

  it("push appends and enables canUndo, clears future", () => {
    const cmd = {
      kind: "scenes" as const,
      label: "テスト",
      undo: async () => {},
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(cmd);
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toHaveLength(1);
    expect(s.future).toEqual([]);
    expect(s.canUndo).toBe(true);
    expect(s.canRedo).toBe(false);
  });

  it("deduplicates a retried backend operation across both history stacks", async () => {
    const original = {
      kind: "codex" as const,
      label: "original",
      operationId: "undo-journal-1",
      undo: async () => {},
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(original);
    useGlobalHistoryStore.getState().push({
      ...original,
      label: "retried response",
    });
    expect(useGlobalHistoryStore.getState().past).toEqual([original]);

    await useGlobalHistoryStore.getState().undo();

    useGlobalHistoryStore.getState().push({
      ...original,
      label: "retried response",
    });

    const state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([]);
    expect(state.future).toEqual([original]);
    expect(state.canUndo).toBe(false);
    expect(state.canRedo).toBe(true);
  });

  it("keeps an evicted operation id seen for delayed retries", () => {
    const original = {
      kind: "codex" as const,
      label: "original",
      operationId: "undo-journal-evicted",
      undo: async () => {},
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(original);
    for (let i = 0; i < 50; i++) {
      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: `later-${i}`,
        undo: async () => {},
        redo: async () => {},
      });
    }
    expect(useGlobalHistoryStore.getState().past).not.toContain(original);

    useGlobalHistoryStore.getState().push({
      ...original,
      label: "delayed retry",
    });

    expect(useGlobalHistoryStore.getState().past).toHaveLength(50);
    expect(
      useGlobalHistoryStore
        .getState()
        .past.some((entry) => entry.label === "delayed retry"),
    ).toBe(false);
  });

  it("keeps an invalidated operation id seen for delayed retries", () => {
    const original = {
      kind: "codex" as const,
      label: "original",
      operationId: "undo-journal-invalidated",
      entityId: "codex-1",
      undo: async () => {},
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(original);
    useGlobalHistoryStore.getState().invalidateForEntity("codex", "codex-1");
    expect(useGlobalHistoryStore.getState().past).toEqual([]);

    useGlobalHistoryStore.getState().push({
      ...original,
      label: "delayed retry",
    });

    expect(useGlobalHistoryStore.getState().past).toEqual([]);
  });

  it.each([
    ["chronicle", "event-1"],
    ["scenes", "scene-1"],
  ] as const)(
    "invalidating an affected %s entity drops the whole composite command",
    (kind, entityId) => {
      const bulk = {
        kind: "chronicle" as const,
        label: "mixed Chronicle edit",
        affectedEntities: [
          { kind: "chronicle" as const, entityId: "event-1" },
          { kind: "scenes" as const, entityId: "scene-1" },
        ],
        undo: async () => {},
        redo: async () => {},
      };
      const unrelated = {
        kind: "chronicle" as const,
        label: "unrelated",
        entityId: "event-other",
        undo: async () => {},
        redo: async () => {},
      };
      useGlobalHistoryStore.getState().push(bulk);
      useGlobalHistoryStore.getState().push(unrelated);

      useGlobalHistoryStore.getState().invalidateForEntity(kind, entityId);

      expect(useGlobalHistoryStore.getState().past).toEqual([unrelated]);
    },
  );

  it("clear resets operation ids for the next project/session", () => {
    const command = {
      kind: "codex" as const,
      label: "project A",
      operationId: "project-local-operation",
      undo: async () => {},
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(command);
    useGlobalHistoryStore.getState().clear();
    useGlobalHistoryStore.getState().push({
      ...command,
      label: "project B",
    });

    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
    expect(useGlobalHistoryStore.getState().past[0].label).toBe("project B");
  });

  it("push trims past to max size 50", () => {
    for (let i = 0; i < 60; i++) {
      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: `op-${i}`,
        undo: async () => {},
        redo: async () => {},
      });
    }
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toHaveLength(50);
    expect(s.past[0].label).toBe("op-10");
    expect(s.past[49].label).toBe("op-59");
  });

  it("undo invokes the cmd.undo and moves entry to future", async () => {
    let undoCalled = false;
    useGlobalHistoryStore.getState().push({
      kind: "codex",
      label: "X",
      undo: async () => {
        undoCalled = true;
      },
      redo: async () => {},
    });
    await useGlobalHistoryStore.getState().undo();
    const s = useGlobalHistoryStore.getState();
    expect(undoCalled).toBe(true);
    expect(s.past).toHaveLength(0);
    expect(s.future).toHaveLength(1);
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(true);
  });

  it("redo invokes the cmd.redo and moves entry to past", async () => {
    let redoCalled = false;
    useGlobalHistoryStore.getState().push({
      kind: "codex",
      label: "X",
      undo: async () => {},
      redo: async () => {
        redoCalled = true;
      },
    });
    await useGlobalHistoryStore.getState().undo();
    await useGlobalHistoryStore.getState().redo();
    const s = useGlobalHistoryStore.getState();
    expect(redoCalled).toBe(true);
    expect(s.past).toHaveLength(1);
    expect(s.future).toHaveLength(0);
  });

  it("isReplaying flag is true during undo", async () => {
    let observedReplaying = false;
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "X",
      undo: async () => {
        observedReplaying = useGlobalHistoryStore.getState().isReplaying;
      },
      redo: async () => {},
    });
    await useGlobalHistoryStore.getState().undo();
    expect(observedReplaying).toBe(true);
    expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
  });

  it("undo throwing clears history and rethrows", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "X",
      undo: async () => {
        throw new Error("boom");
      },
      redo: async () => {},
    });
    await expect(useGlobalHistoryStore.getState().undo()).rejects.toThrow(
      "boom",
    );
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.isReplaying).toBe(false);
  });

  it("keeps the undo command reachable after an unknown IPC outcome", async () => {
    let undoCalls = 0;
    const unknown = new IpcInvokeError("plot_thread_restore_snapshot", {
      code: "IPC_TIMEOUT",
      message: "native outcome is unknown",
      retryable: true,
      outcome: "unknown",
    });
    const command = {
      kind: "plot" as const,
      label: "restore plot snapshot",
      undo: async () => {
        undoCalls++;
        if (undoCalls === 1) throw unknown;
      },
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(command);

    await expect(useGlobalHistoryStore.getState().undo()).rejects.toBe(unknown);

    let state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([command]);
    expect(state.future).toEqual([]);
    expect(state.canUndo).toBe(true);
    expect(state.canRedo).toBe(false);
    expect(state.isReplaying).toBe(false);

    await useGlobalHistoryStore.getState().undo();

    state = useGlobalHistoryStore.getState();
    expect(undoCalls).toBe(2);
    expect(state.past).toEqual([]);
    expect(state.future).toEqual([command]);
  });

  it("version conflict on undo drops only the failed entry and keeps history", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "keep-me",
      undo: async () => {},
      redo: async () => {},
    });
    useGlobalHistoryStore.getState().push({
      kind: "codex",
      label: "stale",
      entityId: "entry-1",
      undo: async () => {
        throw new Error(
          "codex entry 'entry-1' version 2 conflict during journal restore",
        );
      },
      redo: async () => {},
    });
    await useGlobalHistoryStore.getState().undo();
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toHaveLength(1);
    expect(s.past[0].label).toBe("keep-me");
    expect(s.future).toEqual([]);
    expect(s.canUndo).toBe(true);
  });

  it("version conflict on redo drops only the failed entry", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "codex",
      label: "stale",
      entityId: "entry-2",
      undo: async () => {},
      redo: async () => {
        throw new Error(
          "Codex entry 'entry-2' version conflict: expected 1 but database has 3",
        );
      },
    });
    await useGlobalHistoryStore.getState().undo();
    await useGlobalHistoryStore.getState().redo();
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.canRedo).toBe(false);
  });

  it("retains an opted-in Phase command on the undo stack after a version conflict", async () => {
    const command = {
      kind: "phase" as const,
      label: "stale phase",
      entityId: "phase-1",
      documentKey: {
        kind: "codex" as const,
        id: "entry-1",
        phaseId: "phase-1",
      },
      retainOnVersionConflict: true,
      undo: async () => {
        throw new PhaseVersionConflictError("phase-1");
      },
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(command);

    await useGlobalHistoryStore.getState().undo();

    const state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([command]);
    expect(state.future).toEqual([]);
    expect(state.canUndo).toBe(true);
    expect(state.canRedo).toBe(false);
    expect(state.isReplaying).toBe(false);
  });

  it("retains an opted-in Phase command on the redo stack after a version conflict", async () => {
    const command = {
      kind: "phase" as const,
      label: "stale phase",
      entityId: "phase-1",
      documentKey: {
        kind: "codex" as const,
        id: "entry-1",
        phaseId: "phase-1",
      },
      retainOnVersionConflict: true,
      undo: async () => {},
      redo: async () => {
        throw new PhaseVersionConflictError("phase-1");
      },
    };
    useGlobalHistoryStore.getState().push(command);
    await useGlobalHistoryStore.getState().undo();

    await useGlobalHistoryStore.getState().redo();

    const state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([]);
    expect(state.future).toEqual([command]);
    expect(state.canUndo).toBe(false);
    expect(state.canRedo).toBe(true);
    expect(state.isReplaying).toBe(false);
  });

  it("redo throwing clears history and rethrows", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "X",
      undo: async () => {},
      redo: async () => {
        throw new Error("boom");
      },
    });
    await useGlobalHistoryStore.getState().undo();
    await expect(useGlobalHistoryStore.getState().redo()).rejects.toThrow(
      "boom",
    );
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
  });

  it("keeps the redo command reachable after an unknown IPC outcome", async () => {
    let redoCalls = 0;
    const unknown = new IpcInvokeError("plot_thread_restore_snapshot", {
      code: "IPC_TIMEOUT",
      message: "native outcome is unknown",
      retryable: true,
      outcome: "unknown",
    });
    const command = {
      kind: "plot" as const,
      label: "restore plot snapshot",
      undo: async () => {},
      redo: async () => {
        redoCalls++;
        if (redoCalls === 1) throw unknown;
      },
    };
    useGlobalHistoryStore.getState().push(command);
    await useGlobalHistoryStore.getState().undo();

    await expect(useGlobalHistoryStore.getState().redo()).rejects.toBe(unknown);

    let state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([]);
    expect(state.future).toEqual([command]);
    expect(state.canUndo).toBe(false);
    expect(state.canRedo).toBe(true);
    expect(state.isReplaying).toBe(false);

    await useGlobalHistoryStore.getState().redo();

    state = useGlobalHistoryStore.getState();
    expect(redoCalls).toBe(2);
    expect(state.past).toEqual([command]);
    expect(state.future).toEqual([]);
  });

  it("keeps both stacks when Native could not revoke an approval, even if the text says version conflict", async () => {
    // SRD/1 HK3: the code is checked before the version-conflict wording.
    const refused = () =>
      new IpcInvokeError("history_replay", {
        code: "NEX_EXISTENCE_SYNC_FAILED",
        message: "NEX_EXISTENCE_SYNC_FAILED: version conflict",
        retryable: true,
        outcome: "failed",
      });
    let fail = true;
    const command = {
      kind: "plot" as const,
      label: "remove imported event",
      undo: async () => {
        if (fail) throw refused();
      },
      redo: async () => {
        if (fail) throw refused();
      },
    };
    useGlobalHistoryStore.getState().push(command);

    await expect(useGlobalHistoryStore.getState().undo()).rejects.toThrow(
      "NEX_EXISTENCE_SYNC_FAILED",
    );
    let state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([command]);
    expect(state.future).toEqual([]);
    expect(state.isReplaying).toBe(false);

    fail = false;
    await useGlobalHistoryStore.getState().undo();
    fail = true;
    await expect(useGlobalHistoryStore.getState().redo()).rejects.toThrow(
      "NEX_EXISTENCE_SYNC_FAILED",
    );
    state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([]);
    expect(state.future).toEqual([command]);
    expect(state.isReplaying).toBe(false);
  });

  it.each(["undo", "redo"] as const)(
    "%s drops only a Codex step refused for added content and notifies once",
    async (direction) => {
      const notify = vi.spyOn(toast, "error").mockReturnValue("");
      const translate = vi.spyOn(i18next, "t").mockReturnValue("Added content");
      const conflict = vi.fn();
      setUndoConflictHandler(conflict);
      const dropped = vi.fn();
      setHistoryDropHandler(dropped);
      let entry: { detail: string } | null = { detail: "Added" };
      const remove = async () => {
        if (entry?.detail) {
          throw Object.assign(
            new Error("CODEX_HISTORY_CONTENT_ADDED: refused"),
            {
              code: "CODEX_HISTORY_CONTENT_ADDED",
            },
          );
        }
        entry = null;
      };
      const previous = {
        kind: "scenes" as const,
        label: "previous",
        undo: vi.fn(async () => {}),
        redo: vi.fn(async () => {}),
      };
      const refused = {
        kind: "codex" as const,
        label: "refused",
        retainOnVersionConflict: true,
        undo: direction === "undo" ? remove : async () => {},
        redo: direction === "redo" ? remove : async () => {},
      };
      const following = { ...previous, label: "following" };
      try {
        useGlobalHistoryStore.setState({
          past: direction === "undo" ? [previous, refused] : [previous],
          future: direction === "redo" ? [refused, following] : [following],
          canUndo: true,
          canRedo: true,
        });
        await useGlobalHistoryStore.getState()[direction]();
        expect(useGlobalHistoryStore.getState().past).toEqual([previous]);
        expect(useGlobalHistoryStore.getState().future).toEqual([following]);
        expect(entry).toEqual({ detail: "Added" });
        expect(translate).toHaveBeenCalledExactlyOnceWith(
          direction === "undo"
            ? "codex.history.createUndoContentAdded"
            : "codex.history.deleteRedoContentAdded",
        );
        expect(notify).toHaveBeenCalledExactlyOnceWith("Added content");
        expect(conflict).not.toHaveBeenCalled();
        // 版の衝突の知らせは重ねない。
        expect(dropped).not.toHaveBeenCalled();
        expect(previous.undo).not.toHaveBeenCalled();
        await useGlobalHistoryStore.getState().undo();
        expect(previous.undo).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledTimes(1);
      } finally {
        setUndoConflictHandler(null);
        setHistoryDropHandler(null);
        translate.mockRestore();
        notify.mockRestore();
      }
    },
  );

  it("undo while already replaying is a no-op", async () => {
    let undoCount = 0;
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "X",
      undo: async () => {
        undoCount++;
        // Try to call undo again from inside undo — should be ignored
        await useGlobalHistoryStore.getState().undo();
      },
      redo: async () => {},
    });
    await useGlobalHistoryStore.getState().undo();
    expect(undoCount).toBe(1);
  });

  it("push is a no-op while replaying", async () => {
    let observedFutureLen = -1;
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "outer",
      undo: async () => {
        // Misbehaving inner code tries to push during undo; should be ignored
        // by the safety net even if a call site forgets to guard.
        useGlobalHistoryStore.getState().push({
          kind: "scenes",
          label: "inner",
          undo: async () => {},
          redo: async () => {},
        });
        observedFutureLen = useGlobalHistoryStore.getState().future.length;
      },
      redo: async () => {},
    });
    await useGlobalHistoryStore.getState().undo();
    const s = useGlobalHistoryStore.getState();
    // The inner push was ignored, so future contains exactly the outer cmd
    expect(s.past).toHaveLength(0);
    expect(s.future).toHaveLength(1);
    expect(s.future[0].label).toBe("outer");
    // While replaying, future was still empty (push had not yet appended outer
    // to future and the inner push was rejected outright).
    expect(observedFutureLen).toBe(0);
  });

  it("does not resurrect an undo command invalidated while replay is in flight", async () => {
    const keep = {
      kind: "scenes" as const,
      label: "keep",
      entityId: "scene-keep",
      undo: async () => {},
      redo: async () => {},
    };
    let releaseUndo!: () => void;
    const undoGate = new Promise<void>((resolve) => {
      releaseUndo = resolve;
    });
    const invalidated = {
      kind: "codex" as const,
      label: "invalidated",
      entityId: "codex-invalidated",
      undo: () => undoGate,
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().push(keep);
    useGlobalHistoryStore.getState().push(invalidated);

    const undoing = useGlobalHistoryStore.getState().undo();
    expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
    useGlobalHistoryStore
      .getState()
      .invalidateForEntity("codex", "codex-invalidated");
    expect(useGlobalHistoryStore.getState().past).toEqual([keep]);

    releaseUndo();
    await undoing;

    const state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([keep]);
    expect(state.future).toEqual([]);
    expect(state.canUndo).toBe(true);
    expect(state.canRedo).toBe(false);
    expect(state.isReplaying).toBe(false);
  });

  it("does not resurrect a redo command invalidated while replay is in flight", async () => {
    const keep = {
      kind: "scenes" as const,
      label: "keep",
      entityId: "scene-keep",
      undo: async () => {},
      redo: async () => {},
    };
    let releaseRedo!: () => void;
    const redoGate = new Promise<void>((resolve) => {
      releaseRedo = resolve;
    });
    const invalidated = {
      kind: "codex" as const,
      label: "invalidated",
      entityId: "codex-invalidated",
      undo: async () => {},
      redo: () => redoGate,
    };
    useGlobalHistoryStore.getState().push(keep);
    useGlobalHistoryStore.getState().push(invalidated);
    await useGlobalHistoryStore.getState().undo();

    const redoing = useGlobalHistoryStore.getState().redo();
    expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
    useGlobalHistoryStore
      .getState()
      .invalidateForEntity("codex", "codex-invalidated");
    expect(useGlobalHistoryStore.getState().future).toEqual([]);

    releaseRedo();
    await redoing;

    const state = useGlobalHistoryStore.getState();
    expect(state.past).toEqual([keep]);
    expect(state.future).toEqual([]);
    expect(state.canUndo).toBe(true);
    expect(state.canRedo).toBe(false);
    expect(state.isReplaying).toBe(false);
  });

  it("keeps both history stacks unchanged while a lifecycle lease is active", async () => {
    let firstUndoCalls = 0;
    let secondRedoCalls = 0;
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "first",
      undo: async () => {
        firstUndoCalls++;
      },
      redo: async () => {},
    });
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "second",
      undo: async () => {},
      redo: async () => {
        secondRedoCalls++;
      },
    });
    await useGlobalHistoryStore.getState().undo();
    const before = useGlobalHistoryStore.getState();
    const lease = acquireQuiescenceLease("workspace-open");

    await useGlobalHistoryStore.getState().undo();
    await useGlobalHistoryStore.getState().redo();

    const after = useGlobalHistoryStore.getState();
    expect(firstUndoCalls).toBe(0);
    expect(secondRedoCalls).toBe(0);
    expect(after.past).toEqual(before.past);
    expect(after.future).toEqual(before.future);
    expect(after.canUndo).toBe(before.canUndo);
    expect(after.canRedo).toBe(before.canRedo);
    expect(after.isReplaying).toBe(false);
    lease.release();
  });

  it("全員が保持を解除するまで両スタックを動かさず、同じ解除は二度数えない", async () => {
    const { push, undo, redo } = useGlobalHistoryStore.getState();
    const firstUndo = vi.fn(async () => {});
    const nextRedo = vi.fn(async () => {});
    push({ kind: "scenes", label: "A", undo: firstUndo, redo: async () => {} });
    push({ kind: "scenes", label: "B", undo: async () => {}, redo: nextRedo });
    await undo();
    const before = useGlobalHistoryStore.getState();
    const first = acquireHistoryReplayHold();
    await undo(); // 再生中でなければ、取得を呼んだ同期区間から止まる。
    const releaseFirst = await first;
    const releaseSecond = await acquireHistoryReplayHold();
    releaseFirst();
    releaseFirst();
    try {
      await undo();
      await redo();
      expect(firstUndo).not.toHaveBeenCalled();
      expect(nextRedo).not.toHaveBeenCalled();
      expect(useGlobalHistoryStore.getState()).toBe(before);
    } finally {
      releaseSecond();
    }
    await redo();
    await undo();
    await undo();
    expect(firstUndo).toHaveBeenCalledOnce();
    expect(nextRedo).toHaveBeenCalledOnce();
  });

  it("先行 undo が終わるまで取得は解決せず、解決直後の同期 undo も止める", async () => {
    const { push, undo } = useGlobalHistoryStore.getState();
    const earlier = vi.fn(async () => {});
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    push({ kind: "scenes", label: "A", undo: earlier, redo: async () => {} });
    push({ kind: "scenes", label: "B", undo: () => gate, redo: vi.fn() });
    const replay = undo();
    const acquired = vi.fn();
    let pending;
    try {
      pending = acquireHistoryReplayHold().then((release) => {
        acquired();
        const blocked = undo();
        release();
        return blocked;
      });
      await Promise.resolve();
      expect(acquired).not.toHaveBeenCalled();
    } finally {
      finish();
      await replay;
    }
    await pending;
    expect(acquired).toHaveBeenCalledOnce();
    expect(earlier).not.toHaveBeenCalled();
    await undo();
    expect(earlier).toHaveBeenCalledOnce();
  });

  it("exposes an in-flight replay to strict quiescence", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "slow undo",
      undo: () => gate,
      redo: async () => {},
    });

    const undoing = useGlobalHistoryStore.getState().undo();
    let flushed = false;
    const flushing = flushQuiescenceProviderStage("scoped-mutations").then(
      () => {
        flushed = true;
      },
    );
    await Promise.resolve();
    expect(flushed).toBe(false);

    release();
    await Promise.all([undoing, flushing]);
    expect(flushed).toBe(true);
  });

  it("does not start a new compound transaction under a lifecycle lease", async () => {
    const operation = vi.fn(async () => {});
    acquireQuiescenceLease("window-close");

    await useGlobalHistoryStore
      .getState()
      .runAsTransaction({ kind: "plot", label: "blocked import" }, operation);

    expect(operation).not.toHaveBeenCalled();
    expect(useGlobalHistoryStore.getState().past).toEqual([]);
    expect(useGlobalHistoryStore.getState().future).toEqual([]);
  });

  it("clear removes both past and future and resets canUndo/canRedo", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "X",
      undo: async () => {},
      redo: async () => {},
    });
    await useGlobalHistoryStore.getState().undo();
    useGlobalHistoryStore.getState().clear();
    const s = useGlobalHistoryStore.getState();
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(false);
  });

  describe("discard（積んだ直後の段だけを外す）", () => {
    const command = (label: string, operationId: string): HistoryCommand => ({
      kind: "codex",
      label,
      operationId,
      undo: async () => {},
      redo: async () => {},
    });
    const history = () => useGlobalHistoryStore.getState();

    it("push は積めた時 true を返し、同じ操作の重複では false を返す", () => {
      const first = command("一", "op-1");
      expect(history().push(first)).toBe(true);
      expect(history().push(command("二", "op-1"))).toBe(false);
      expect(history().past).toHaveLength(1);
      expect(history().past[0]).toBe(first);
    });

    it("同じ段（参照）だけを past から外し、後に積まれた段と future には触れない", async () => {
      const target = command("対象", "op-target");
      const later = command("後の段", "op-later");
      const newest = command("最新", "op-newest");
      history().push(target);
      history().push(later);
      history().push(newest);
      await history().undo();
      history().discard(target);
      expect(history().past).toHaveLength(1);
      expect(history().past[0]).toBe(later);
      expect(history().future).toHaveLength(1);
      expect(history().future[0]).toBe(newest);
    });

    it("外した段の操作は忘れるので、同じ操作を積み直せる", () => {
      const first = command("一", "op-retry");
      history().push(first);
      history().discard(first);
      expect(history().past).toEqual([]);
      const again = command("再", "op-retry");
      expect(history().push(again)).toBe(true);
      expect(history().past).toHaveLength(1);
      expect(history().past[0]).toBe(again);
    });

    it("移動でない段の再生中は外さず、再生している段の行き先を保つ", async () => {
      let release!: () => void;
      const target: HistoryCommand = {
        ...command("対象", "op-replaying"),
        undo: () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      };
      history().push(target);
      const replay = history().undo();
      history().discard(target);
      release();
      await replay;
      expect(history().past).toEqual([]);
      expect(history().future).toHaveLength(1);
      expect(history().future[0]).toBe(target);
    });

    it("past に同じ参照が無ければ何もしない", () => {
      const kept = command("残", "op-kept");
      history().push(kept);
      history().discard(command("別", "op-other"));
      expect(history().past).toHaveLength(1);
      expect(history().past[0]).toBe(kept);
    });

    it("取り消し済みで future にある段は、discard では外さない", async () => {
      const undone = command("取", "op-undone");
      history().push(undone);
      await history().undo();
      history().discard(undone);
      expect(history().past).toEqual([]);
      expect(history().future).toHaveLength(1);
      expect(history().future[0]).toBe(undone);
    });

    it("積んだ時に空にした redo は、その段を外した時に future へ再び載る", async () => {
      const undone = command("取", "op-undone-redo");
      const added = command("追", "op-added-redo");
      history().push(undone);
      await history().undo();
      history().push(added);
      expect(history().future).toEqual([]);
      history().discard(added);
      expect(history().past).toEqual([]);
      expect(history().future).toHaveLength(1);
      expect(history().future[0]).toBe(undone);
      expect(history().canRedo).toBe(true);
    });

    it("外す前に段の除外が走っていたら、空にした redo は future へ載せない", async () => {
      const undone = command("取", "op-undone-epoch");
      const added = command("追", "op-added-epoch");
      history().push(undone);
      await history().undo();
      history().push(added);
      history().invalidateKind("chronicle");
      history().discard(added);
      expect(history().past).toEqual([]);
      expect(history().future).toEqual([]);
      expect(history().canRedo).toBe(false);
    });

    it("外す段の後に別の段が積まれていたら、空にした redo は future に入れない", async () => {
      const undone = command("取", "op-undone-later");
      const added = command("追", "op-added-later");
      const later = command("後", "op-later-after");
      history().push(undone);
      await history().undo();
      history().push(added);
      history().push(later);
      expect(history().future).toEqual([]);
      history().discard(added);
      expect(history().past).toHaveLength(1);
      expect(history().past[0]).toBe(later);
      expect(history().future).toEqual([]);
      expect(history().canRedo).toBe(false);
    });
  });

  describe("replay guard (inline-AI pending veto)", () => {
    afterEach(() => setHistoryReplayGuard(null));

    it("vetoes undo without running cmd.undo when the guard returns true", async () => {
      let undoCalled = false;
      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: "X",
        undo: async () => {
          undoCalled = true;
        },
        redo: async () => {},
      });
      setHistoryReplayGuard(() => true);
      await useGlobalHistoryStore.getState().undo();
      expect(undoCalled).toBe(false);
      // History is untouched — the entry stays in past for later replay.
      expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
    });

    it("vetoes redo without running cmd.redo when the guard returns true", async () => {
      let redoCalled = false;
      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: "X",
        undo: async () => {},
        redo: async () => {
          redoCalled = true;
        },
      });
      await useGlobalHistoryStore.getState().undo(); // move to future
      setHistoryReplayGuard(() => true);
      await useGlobalHistoryStore.getState().redo();
      expect(redoCalled).toBe(false);
      expect(useGlobalHistoryStore.getState().future).toHaveLength(1);
    });

    it("does not fire the guard when there is nothing to undo", () => {
      let calls = 0;
      setHistoryReplayGuard(() => {
        calls++;
        return true;
      });
      void useGlobalHistoryStore.getState().undo();
      expect(calls).toBe(0);
    });

    it("allows undo when the guard returns false", async () => {
      let undoCalled = false;
      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: "X",
        undo: async () => {
          undoCalled = true;
        },
        redo: async () => {},
      });
      setHistoryReplayGuard(() => false);
      await useGlobalHistoryStore.getState().undo();
      expect(undoCalled).toBe(true);
    });

    it("keeps undo and redo on their source stack while Chat navigation is blocked", async () => {
      const undo = vi.fn(async () => {});
      const redo = vi.fn(async () => {});
      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: "Tree authority change",
        undo,
        redo,
      });
      setChatNavigationBlocker(() => true);

      await useGlobalHistoryStore.getState().undo();

      expect(undo).not.toHaveBeenCalled();
      expect(useGlobalHistoryStore.getState().past).toHaveLength(1);

      setChatNavigationBlocker(null);
      await useGlobalHistoryStore.getState().undo();
      expect(undo).toHaveBeenCalledOnce();
      expect(useGlobalHistoryStore.getState().future).toHaveLength(1);

      setChatNavigationBlocker(() => true);
      await useGlobalHistoryStore.getState().redo();
      expect(redo).not.toHaveBeenCalled();
      expect(useGlobalHistoryStore.getState().future).toHaveLength(1);
    });
  });

  describe("runAsTransaction (batch grouping)", () => {
    it("does not absorb an unrelated push while the transaction awaits", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const transaction = useGlobalHistoryStore
        .getState()
        .runAsTransaction(
          { kind: "plot", label: "plot import" },
          async (collector) => {
            collector.push({
              kind: "plot",
              label: "plot step",
              undo: async () => {},
              redo: async () => {},
            });
            await gate;
          },
        );

      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: "unrelated edit",
        undo: async () => {},
        redo: async () => {},
      });
      release();
      await transaction;

      expect(
        useGlobalHistoryStore.getState().past.map((entry) => entry.label),
      ).toEqual(["unrelated edit", "plot import"]);
    });

    it("collapses multiple pushes during the callback into a single history entry", async () => {
      await useGlobalHistoryStore
        .getState()
        .runAsTransaction(
          { kind: "plot", label: "複合操作" },
          async (collector) => {
            collector.push({
              kind: "plot",
              label: "step-1",
              undo: async () => {},
              redo: async () => {},
            });
            collector.push({
              kind: "plot",
              label: "step-2",
              undo: async () => {},
              redo: async () => {},
            });
          },
        );
      const s = useGlobalHistoryStore.getState();
      expect(s.past).toHaveLength(1);
      expect(s.past[0].label).toBe("複合操作");
      expect(s.canUndo).toBe(true);
    });

    it("deduplicates retried inner operations after a composite is invalidated", async () => {
      await useGlobalHistoryStore
        .getState()
        .runAsTransaction(
          { kind: "plot", label: "import", entityId: "plot-1" },
          async (collector) => {
            collector.push({
              kind: "plot",
              label: "create thread",
              operationId: "plot-create-journal-1",
              undo: async () => {},
              redo: async () => {},
            });
          },
        );
      expect(useGlobalHistoryStore.getState().past[0].operationIds).toEqual([
        "plot-create-journal-1",
      ]);
      useGlobalHistoryStore.getState().invalidateForEntity("plot", "plot-1");

      await useGlobalHistoryStore
        .getState()
        .runAsTransaction(
          { kind: "plot", label: "retried import", entityId: "plot-1" },
          async (collector) => {
            collector.push({
              kind: "plot",
              label: "retried create",
              operationId: "plot-create-journal-1",
              undo: async () => {},
              redo: async () => {},
            });
          },
        );

      expect(useGlobalHistoryStore.getState().past).toEqual([]);
    });

    it("undo runs collected undos in reverse order; redo runs them forward", async () => {
      const order: string[] = [];
      await useGlobalHistoryStore
        .getState()
        .runAsTransaction(
          { kind: "plot", label: "複合" },
          async (collector) => {
            collector.push({
              kind: "plot",
              label: "a",
              undo: async () => {
                order.push("undo-a");
              },
              redo: async () => {
                order.push("redo-a");
              },
            });
            collector.push({
              kind: "plot",
              label: "b",
              undo: async () => {
                order.push("undo-b");
              },
              redo: async () => {
                order.push("redo-b");
              },
            });
          },
        );
      await useGlobalHistoryStore.getState().undo();
      await useGlobalHistoryStore.getState().redo();
      // undo reverses (b then a); redo replays forward (a then b).
      expect(order).toEqual(["undo-b", "undo-a", "redo-a", "redo-b"]);
    });

    it("a single push inside a transaction still produces one entry labelled by the transaction", async () => {
      await useGlobalHistoryStore
        .getState()
        .runAsTransaction(
          { kind: "plot", label: "単一" },
          async (collector) => {
            collector.push({
              kind: "plot",
              label: "inner",
              undo: async () => {},
              redo: async () => {},
            });
          },
        );
      const s = useGlobalHistoryStore.getState();
      expect(s.past).toHaveLength(1);
      expect(s.past[0].label).toBe("単一");
    });

    it("a transaction with no pushes adds nothing to history", async () => {
      await useGlobalHistoryStore
        .getState()
        .runAsTransaction({ kind: "plot", label: "空" }, async () => {});
      const s = useGlobalHistoryStore.getState();
      expect(s.past).toHaveLength(0);
      expect(s.canUndo).toBe(false);
    });

    it("allows nested helpers to share the explicit collector", async () => {
      await useGlobalHistoryStore
        .getState()
        .runAsTransaction(
          { kind: "plot", label: "outer" },
          async (collector) => {
            collector.push({
              kind: "plot",
              label: "x",
              undo: async () => {},
              redo: async () => {},
            });
            await Promise.resolve();
            collector.push({
              kind: "plot",
              label: "y",
              undo: async () => {},
              redo: async () => {},
            });
          },
        );
      const s = useGlobalHistoryStore.getState();
      expect(s.past).toHaveLength(1);
      expect(s.past[0].label).toBe("outer");
    });
  });
});

describe("版の衝突で段が外れた時の知らせ", () => {
  const dropped = vi.fn();
  const history = () => useGlobalHistoryStore.getState();
  const conflict = () => {
    throw new Error(
      "codex entry 'e' version 2 conflict during journal restore",
    );
  };
  const step = (over: Partial<HistoryCommand> = {}): HistoryCommand => ({
    kind: "codex",
    label: "step",
    entityId: "e",
    undo: async () => {},
    redo: async () => {},
    ...over,
  });

  beforeEach(() => {
    _resetQuiescenceLeasesForTests();
    __resetChatNavigationGuardForTests();
    history().clear();
    dropped.mockReset();
    setHistoryDropHandler(dropped);
  });

  afterEach(() => {
    setHistoryDropHandler(null);
    history().clear();
  });

  it("元に戻すが版の衝突で外れると、その段を 1 回知らせる", async () => {
    const command = step({ undo: async () => conflict() });
    history().push(command);
    await history().undo();
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(dropped).toHaveBeenCalledWith(command);
    expect(history().past).toEqual([]);
  });

  it("やり直しが版の衝突で外れても知らせる", async () => {
    const command = step({ redo: async () => conflict() });
    history().push(command);
    await history().undo();
    expect(dropped).not.toHaveBeenCalled();
    await history().redo();
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(dropped).toHaveBeenCalledWith(command);
  });

  it("続けて外れる段は、外れるたびに知らせる", async () => {
    history().push(step({ label: "a", undo: async () => conflict() }));
    history().push(step({ label: "b", undo: async () => conflict() }));
    await history().undo();
    await history().undo();
    expect(dropped.mock.calls.map(([cmd]) => cmd.label)).toEqual(["b", "a"]);
  });

  it("元に戻す・やり直しが通った時は知らせない", async () => {
    history().push(step());
    await history().undo();
    await history().redo();
    expect(dropped).not.toHaveBeenCalled();
  });

  it("結果が分からず段を残す時は知らせない", async () => {
    history().push(
      step({
        undo: async () => {
          throw Object.assign(new Error("version conflict"), {
            outcome: "failed",
          });
        },
      }),
    );
    history().push(
      step({
        undo: async () => {
          throw Object.assign(new Error("reply was lost"), {
            outcome: "unknown",
          });
        },
      }),
    );
    await expect(history().undo()).rejects.toThrow("reply was lost");
    expect(history().past).toHaveLength(2);
    expect(dropped).not.toHaveBeenCalled();
  });

  it("Native が承認を取り消せず段を残す時は知らせない", async () => {
    history().push(
      step({
        undo: async () => {
          throw new IpcInvokeError("history_replay", {
            code: "NEX_EXISTENCE_SYNC_FAILED",
            message: "NEX_EXISTENCE_SYNC_FAILED: version conflict",
            retryable: true,
            outcome: "failed",
          });
        },
      }),
    );
    await expect(history().undo()).rejects.toThrow();
    expect(history().past).toHaveLength(1);
    expect(dropped).not.toHaveBeenCalled();
  });

  it("衝突しても残る段は知らせない", async () => {
    history().push(
      step({ retainOnVersionConflict: true, undo: async () => conflict() }),
    );
    await history().undo();
    expect(history().past).toHaveLength(1);
    expect(dropped).not.toHaveBeenCalled();
  });

  it.each(["undo", "redo"] as const)(
    "残る段でも、%s の再生中に外の書込みが除いていれば知らせる",
    async (direction) => {
      history().push(
        step({
          retainOnVersionConflict: true,
          [direction]: async () => {
            history().invalidateForEntity("codex", "e");
            conflict();
          },
        }),
      );
      if (direction === "redo") await history().undo();
      await history()[direction]();
      expect(history().past).toEqual([]);
      expect(history().future).toEqual([]);
      expect(dropped).toHaveBeenCalledTimes(1);
    },
  );

  it("残る段は、やり直しの衝突でも知らせない", async () => {
    history().push(
      step({ retainOnVersionConflict: true, redo: async () => conflict() }),
    );
    await history().undo();
    await history().redo();
    expect(history().future).toHaveLength(1);
    expect(dropped).not.toHaveBeenCalled();
  });

  it.each(["undo", "redo"] as const)(
    "段が自分で知らせた衝突は、%s で段を外すが共通の知らせも帯も出さない",
    async (direction) => {
      const surfaced = vi.fn();
      setUndoConflictHandler(surfaced);
      history().push(
        step({
          [direction]: async () => {
            throw Object.assign(new Error("tree plan version conflict"), {
              historyNoticeHandled: true,
            });
          },
        }),
      );
      if (direction === "redo") await history().undo();
      await history()[direction]();
      expect(history().past).toEqual([]);
      expect(history().future).toEqual([]);
      expect(dropped).not.toHaveBeenCalled();
      expect(surfaced).not.toHaveBeenCalled();
      setUndoConflictHandler(null);
    },
  );

  it.each(["undo", "redo"] as const)(
    "帯だけを止める衝突は、%s で段を外し、共通の知らせは出して帯は出さない",
    async (direction) => {
      const surfaced = vi.fn();
      setUndoConflictHandler(surfaced);
      const command = step({
        [direction]: async () => {
          throw Object.assign(new Error("field version conflict"), {
            historyConflictSurfaceSkipped: true,
          });
        },
      });
      history().push(command);
      if (direction === "redo") await history().undo();
      await history()[direction]();
      expect(history().past).toEqual([]);
      expect(history().future).toEqual([]);
      expect(dropped).toHaveBeenCalledExactlyOnceWith(command);
      expect(surfaced).not.toHaveBeenCalled();
      setUndoConflictHandler(null);
    },
  );

  it("印の無い衝突は、今までどおり帯の処理を呼ぶ", async () => {
    const surfaced = vi.fn();
    setUndoConflictHandler(surfaced);
    const command = step({ undo: async () => conflict() });
    history().push(command);
    await history().undo();
    expect(surfaced).toHaveBeenCalledExactlyOnceWith(command);
    setUndoConflictHandler(null);
  });

  it("版の衝突でない失敗では知らせない", async () => {
    history().push(
      step({
        undo: async () => {
          throw new Error("disk full");
        },
      }),
    );
    await expect(history().undo()).rejects.toThrow("disk full");
    expect(dropped).not.toHaveBeenCalled();
  });

  it("再生中に履歴が全部消された時は知らせない", async () => {
    history().push(
      step({
        undo: async () => {
          history().clear();
          conflict();
        },
      }),
    );
    await history().undo();
    expect(dropped).not.toHaveBeenCalled();
  });

  it("再生中に外の書込みが段を除いていても、衝突なら知らせる", async () => {
    history().push(
      step({
        undo: async () => {
          history().invalidateForEntity("codex", "e");
          conflict();
        },
      }),
    );
    await history().undo();
    expect(history().past).toEqual([]);
    expect(dropped).toHaveBeenCalledTimes(1);
  });
});
