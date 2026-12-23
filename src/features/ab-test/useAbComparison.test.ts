// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";

// api をモックして DB I/O を切り離す。
const createAbRun = vi.fn();
const setAbRunChosen = vi.fn();
vi.mock("./api", () => ({
  createAbRun: (...args: unknown[]) => createAbRun(...args),
  setAbRunChosen: (...args: unknown[]) => setAbRunChosen(...args),
}));
vi.mock("@/features/ai-audit/api", () => ({
  snapshotAiAuditWorkspacePath: vi.fn(() => "/workspace"),
  beginAiAuditExecutionInWorkspace: vi.fn(
    async (input: Record<string, unknown>) => ({
      ...input,
      expectedWorkspacePath: "/workspace",
      operationId: input.operationId ?? "operation-test",
      executionId: crypto.randomUUID(),
      parentExecutionId: null,
      startedAt: 1,
    }),
  ),
  cacheHitAiAuditExecution: vi.fn(async () => undefined),
}));

import { snapshotAiAuditWorkspacePath } from "@/features/ai-audit/api";
import { abCliFailureKeys, useAbComparison } from "./useAbComparison";
import { buildAbSettingsAuthority, type AbDispatcher } from "./abHarness";
import { normalizeAbConfig } from "./abConfig";
// 失敗の文の訳は、本番では初期の chatStoreSupport が登録する。試験でも先に登録する。
import "@/features/chat/cliFailureTranslations";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { cliFailureCases } from "@/features/chat/cliFailure.testSupport";
import { cliFailureKeys } from "@/features/chat/cliFailureText";

describe("CLI の失敗の文の対応（hook の表と cliFailureText の表）", () => {
  it("hook の表は cliFailureText の表と全 5 件が一致する", () => {
    expect(abCliFailureKeys.size).toBe(5);
    expect([...abCliFailureKeys.entries()].sort()).toEqual(
      [...cliFailureKeys.entries()].sort(),
    );
  });
});

const okDispatch: AbDispatcher = async (_messages, config) => ({
  ok: true,
  text: `out:${config.model ?? "default"}`,
});

const BASE = { messages: [{ role: "user", content: "hi" }] };

describe("useAbComparison", () => {
  beforeEach(() => {
    createAbRun.mockReset();
    setAbRunChosen.mockReset();
    createAbRun.mockResolvedValue({ id: "rec-1" });
    setAbRunChosen.mockResolvedValue(undefined);
    useAiSettingsStore.setState({ settings: { ...DEFAULT_AI_SETTINGS } });
  });

  it("runs all slots and stores results by id + record id", async () => {
    const { result } = renderHook(() =>
      useAbComparison({
        surface: "chat",
        projectId: "p1",
        dispatch: okDispatch,
      }),
    );

    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
        { id: "s3", config: { provider: "sakana", model: "fugu" } },
      ]);
    });

    expect(result.current.state.results.baseline).toEqual({
      ok: true,
      text: "out:default",
    });
    expect(result.current.state.results.s2).toEqual({
      ok: true,
      text: "out:b",
    });
    expect(result.current.state.results.s3).toEqual({
      ok: true,
      text: "out:fugu",
    });
    expect(result.current.state.recordId).toBe("rec-1");
    expect(createAbRun).toHaveBeenCalledTimes(1);
    const arg = createAbRun.mock.calls[0][0];
    expect(arg).toMatchObject({ projectId: "p1", surface: "chat" });
    expect(arg.slots).toEqual([
      {
        slotId: "baseline",
        provider: null,
        model: null,
        promptVariant: null,
        ok: true,
        response: "out:default",
      },
      {
        slotId: "s2",
        provider: null,
        model: "b",
        promptVariant: null,
        ok: true,
        response: "out:b",
      },
      {
        slotId: "s3",
        provider: "sakana",
        model: "fugu",
        promptVariant: null,
        ok: true,
        response: "out:fugu",
      },
    ]);
  });

  it.each(cliFailureCases)(
    "CLI の比較欄と履歴の文: %s %s",
    async (locale, code, expected) => {
      const { changeUiLanguage } = await import("@/lib/i18n");
      await changeUiLanguage(locale);
      const { result } = renderHook(() =>
        useAbComparison({
          surface: "chat",
          projectId: "p1",
          dispatch: async (_, config) =>
            config.model
              ? { ok: true, text: code }
              : { ok: false, error: code },
        }),
      );
      try {
        await act(async () => {
          await result.current.run(BASE, [
            { id: "baseline", config: {} },
            { id: "s2", config: { model: "b" } },
            { id: "s3", config: { model: "c" } },
          ]);
        });
        expect(result.current.state.results.baseline).toEqual({
          ok: false,
          error: expected,
        });
        expect(createAbRun.mock.calls[0][0].slots).toMatchObject([
          { ok: false, response: expected },
          { ok: true, response: code },
          { ok: true, response: code },
        ]);
      } finally {
        await changeUiLanguage("ja");
      }
    },
  );

  it("does not persist when fewer than two slots succeed", async () => {
    const halfFail: AbDispatcher = async (_messages, config) =>
      config.model === "bad"
        ? { ok: false, error: "boom" }
        : { ok: true, text: "ok" };

    const { result } = renderHook(() =>
      useAbComparison({ surface: "chat", projectId: "p1", dispatch: halfFail }),
    );

    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "bad" } },
      ]);
    });

    // baseline ok, s2 fails → only 1 ok → no record.
    expect(result.current.state.results.s2).toEqual({
      ok: false,
      error: "boom",
    });
    expect(result.current.state.recordId).toBeNull();
    expect(createAbRun).not.toHaveBeenCalled();
  });

  it("does not persist when projectId is absent", async () => {
    const { result } = renderHook(() =>
      useAbComparison({ surface: "inline", dispatch: okDispatch }),
    );
    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
      ]);
    });
    expect(createAbRun).not.toHaveBeenCalled();
    expect(result.current.state.recordId).toBeNull();
  });

  it("adopt records the choice by slot id and returns the chosen text", async () => {
    const { result } = renderHook(() =>
      useAbComparison({
        surface: "chat",
        projectId: "p1",
        dispatch: okDispatch,
      }),
    );
    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
      ]);
    });

    let adopted: string | null = null;
    await act(async () => {
      adopted = await result.current.adopt("s2");
    });

    expect(adopted).toBe("out:b");
    expect(result.current.state.chosenId).toBe("s2");
    expect(setAbRunChosen).toHaveBeenCalledWith("p1", "rec-1", "s2");
  });

  it("adopt returns null for a failed slot and does not record", async () => {
    const halfFail: AbDispatcher = async (_messages, config) =>
      config.model === "bad"
        ? { ok: false, error: "boom" }
        : { ok: true, text: "ok" };
    const { result } = renderHook(() =>
      useAbComparison({ surface: "chat", projectId: "p1", dispatch: halfFail }),
    );
    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "bad" } },
      ]);
    });

    let adopted: string | null = "x";
    await act(async () => {
      adopted = await result.current.adopt("s2");
    });
    expect(adopted).toBeNull();
    expect(setAbRunChosen).not.toHaveBeenCalled();
  });

  it("running flag flips true during the run", async () => {
    let resolveRun!: () => void;
    const gate = new Promise<void>((r) => (resolveRun = r));
    const slow: AbDispatcher = async () => {
      await gate;
      return { ok: true, text: "x" };
    };
    const { result } = renderHook(() =>
      useAbComparison({ surface: "chat", dispatch: slow }),
    );

    let runPromise!: ReturnType<typeof result.current.run>;
    act(() => {
      runPromise = result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
      ]);
    });
    await waitFor(() => expect(result.current.state.running).toBe(true));
    await act(async () => {
      resolveRun();
      await runPromise;
    });
    expect(result.current.state.running).toBe(false);
  });

  it.each([DEFAULT_AI_SETTINGS, null])(
    "run の開始時に設定を照合する（%#）",
    async (settings) => {
      const dispatch = vi.fn(okDispatch);
      const { result } = renderHook(() =>
        useAbComparison({ surface: "chat", projectId: "p1", dispatch }),
      );
      const slots = [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
      ];
      useAiSettingsStore.setState({ settings });
      await act(async () => result.current.run(BASE, slots));
      const before = result.current.state;
      const expected =
        settings === null ? null : buildAbSettingsAuthority(settings);
      vi.mocked(snapshotAiAuditWorkspacePath).mockClear();
      dispatch.mockClear();
      createAbRun.mockClear();
      await act(async () => {
        const started = result.current.run(BASE, slots, expected);
        useAiSettingsStore.setState({
          settings: { ...DEFAULT_AI_SETTINGS, model: "m2" },
        });
        await expect(started).resolves.toBe("mismatch");
      });
      expect(snapshotAiAuditWorkspacePath).not.toHaveBeenCalled();
      expect(result.current.state).toBe(before);
      expect(dispatch).not.toHaveBeenCalled();
      expect(createAbRun).not.toHaveBeenCalled();
      await act(async () => result.current.run(BASE, slots));
      expect(dispatch).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["設定", "会話", "会話の切替"])(
    "workspace の取得と run の結果を照合する（%s）",
    async (step) => {
      const dispatch = vi.fn(okDispatch);
      const { result } = renderHook(() =>
        useAbComparison({ surface: "chat", projectId: "p1", dispatch }),
      );
      const slots = [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
      ];
      await act(async () => result.current.run(BASE, slots));
      const before = result.current.state;
      const workspace = vi.mocked(snapshotAiAuditWorkspacePath).mockClear();
      dispatch.mockClear();
      createAbRun.mockClear();
      if (step !== "会話の切替")
        workspace.mockImplementationOnce(() => {
          throw new Error("workspace");
        });
      await act(async () => {
        const started = result.current.run(
          BASE,
          slots,
          step === "設定"
            ? buildAbSettingsAuthority(DEFAULT_AI_SETTINGS)
            : undefined,
          step === "設定" ? undefined : () => step === "会話",
        );
        await expect(started).resolves.toBe("mismatch");
      });
      expect(workspace).toHaveBeenCalledTimes(step === "会話の切替" ? 0 : 1);
      expect(result.current.state).toBe(before);
      expect(dispatch).not.toHaveBeenCalled();
      expect(createAbRun).not.toHaveBeenCalled();
      await act(async () => {
        expect(await result.current.adopt("s2")).toBe("out:b");
      });
      expect(setAbRunChosen).toHaveBeenCalledExactlyOnceWith(
        "p1",
        "rec-1",
        "s2",
      );
    },
  );

  it("本文の run は引数二つで workspace を取得する", async () => {
    const dispatch = vi.fn(okDispatch);
    const { result } = renderHook(() =>
      useAbComparison({ surface: "inline", dispatch }),
    );
    vi.mocked(snapshotAiAuditWorkspacePath).mockImplementationOnce(() => {
      throw new Error("workspace");
    });
    await expect(result.current.run(BASE, [])).rejects.toThrow("workspace");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("reuses unchanged ok slots and only regenerates edited ones", async () => {
    const calls: string[] = [];
    const dispatch: AbDispatcher = async (_messages, config) => {
      calls.push(config.model ?? "default");
      return { ok: true, text: `out:${config.model ?? "default"}` };
    };
    const { result } = renderHook(() =>
      useAbComparison({ surface: "chat", projectId: "p1", dispatch }),
    );

    // 1st: baseline(default) + s2(b1) both generated.
    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b1" } },
      ]);
    });

    // 2nd: baseline unchanged → reused; s2 edited to b2 → regenerated.
    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b2" } },
      ]);
    });

    expect(result.current.state.results.baseline).toEqual({
      ok: true,
      text: "out:default",
    });
    expect(result.current.state.results.s2).toEqual({
      ok: true,
      text: "out:b2",
    });

    // baseline dispatched once total = not regenerated.
    expect(calls.filter((c) => c === "default")).toHaveLength(1);
    expect(calls).toEqual(["default", "b1", "b2"]);
    expect(createAbRun).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a slot whose model is unchanged but whose endpoint changed", async () => {
    const calls: string[] = [];
    const dispatch: AbDispatcher = async (_messages, config) => {
      calls.push(config.endpointId ?? "none");
      return { ok: true, text: `out:${config.endpointId ?? "none"}` };
    };
    const { result } = renderHook(() =>
      useAbComparison({ surface: "chat", projectId: "p1", dispatch }),
    );
    const slot = (endpointId: string) => ({
      id: "s2",
      config: normalizeAbConfig(
        { model: "m", endpointId },
        true,
        "openai-compatible",
      ),
    });

    await act(async () => {
      await result.current.run(BASE, [slot("endpoint-a")]);
    });
    await act(async () => {
      await result.current.run(BASE, [slot("endpoint-b")]);
    });

    expect(calls).toEqual(["endpoint-a", "endpoint-b"]);
    expect(result.current.state.results.s2).toEqual({
      ok: true,
      text: "out:endpoint-b",
    });
  });

  it("regenerates unchanged slots when effective AI settings change", async () => {
    const calls: string[] = [];
    const dispatch: AbDispatcher = async (_messages, config) => {
      calls.push(config.model ?? "default");
      return { ok: true, text: `out:${config.model ?? "default"}` };
    };
    const { result } = renderHook(() =>
      useAbComparison({ surface: "chat", projectId: "p1", dispatch }),
    );
    const slots = [{ id: "baseline", config: {} }];

    await act(async () => result.current.run(BASE, slots));
    useAiSettingsStore.setState({
      settings: { ...DEFAULT_AI_SETTINGS, model: "new-default-model" },
    });
    await act(async () => result.current.run(BASE, slots));

    expect(calls).toEqual(["default", "default"]);
  });

  it("does not retain reuse authority when AI settings drift during a run", async () => {
    let calls = 0;
    const dispatch: AbDispatcher = async () => {
      calls += 1;
      if (calls === 1) {
        useAiSettingsStore.setState({
          settings: { ...DEFAULT_AI_SETTINGS, model: "mid-run-drift" },
        });
        useAiSettingsStore.setState({ settings: { ...DEFAULT_AI_SETTINGS } });
      }
      return { ok: true, text: `result-${calls}` };
    };
    const { result } = renderHook(() =>
      useAbComparison({ surface: "chat", projectId: "p1", dispatch }),
    );
    const slots = [{ id: "baseline", config: {} }];

    await act(async () => result.current.run(BASE, slots));
    // The settings returned to the exact start authority before completion.
    // A final-snapshot-only check would falsely authorize reuse here.
    await act(async () => result.current.run(BASE, slots));

    expect(calls).toBe(2);
    expect(result.current.state.results.baseline).toEqual({
      ok: true,
      text: "result-2",
    });
  });

  it("invalidate drops a slot result, keeps others, and makes it unadoptable", async () => {
    const { result } = renderHook(() =>
      useAbComparison({
        surface: "chat",
        projectId: "p1",
        dispatch: okDispatch,
      }),
    );
    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
      ]);
    });
    expect(result.current.state.results.s2).toEqual({
      ok: true,
      text: "out:b",
    });

    act(() => result.current.invalidate("s2"));

    expect(result.current.state.results.baseline).toEqual({
      ok: true,
      text: "out:default",
    });
    expect(result.current.state.results.s2).toBeNull();

    let adoptedS2: string | null = "x";
    await act(async () => {
      adoptedS2 = await result.current.adopt("s2");
    });
    expect(adoptedS2).toBeNull();

    let adoptedBase: string | null = null;
    await act(async () => {
      adoptedBase = await result.current.adopt("baseline");
    });
    expect(adoptedBase).toBe("out:default");
    // invalidate diverged the displayed state from the persisted record →
    // recordId was cleared, so adopting now returns text but skips the DB write
    // (no chosen written against a stale/mismatched record).
    expect(setAbRunChosen).not.toHaveBeenCalled();
  });

  it("invalidate unsets chosen when the chosen slot is invalidated", async () => {
    const { result } = renderHook(() =>
      useAbComparison({
        surface: "chat",
        projectId: "p1",
        dispatch: okDispatch,
      }),
    );
    await act(async () => {
      await result.current.run(BASE, [
        { id: "baseline", config: {} },
        { id: "s2", config: { model: "b" } },
      ]);
    });
    await act(async () => {
      await result.current.adopt("s2");
    });
    expect(result.current.state.chosenId).toBe("s2");

    act(() => result.current.invalidate("s2"));
    expect(result.current.state.chosenId).toBeNull();
  });

  it("候補の照会は、同じ実行の同じ枠だけを今の候補とみなす", async () => {
    const dispatch = vi.fn(okDispatch);
    const { result } = renderHook(() =>
      useAbComparison({ surface: "inline", dispatch }),
    );
    const slots = [
      { id: "baseline", config: {} },
      { id: "s2", config: { model: "b" } },
    ];
    const run = () => result.current.run(BASE, slots);
    const track = () => result.current.trackCandidate("baseline");
    expect(track()()).toBe(false);
    await act(run);
    const first = track();
    act(() => result.current.invalidate("s2"));
    expect(first()).toBe(true);

    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch.mockImplementationOnce(async (...args) => {
      await wait;
      return okDispatch(...args);
    });
    let retry!: ReturnType<typeof run>;
    act(() => {
      retry = run();
    });
    expect(first()).toBe(false);
    await waitFor(() => expect(result.current.state.running).toBe(true));
    const reused = track();
    expect(reused()).toBe(true);
    await act(async () => {
      release();
      await retry;
    });
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(first()).toBe(false);
    expect(reused()).toBe(false);
    const next = track();
    expect(next()).toBe(true);
    act(() => result.current.invalidate("baseline"));
    expect(next()).toBe(false);
    await act(run);
    const last = track();
    expect(last()).toBe(true);
    act(() => result.current.reset());
    expect(last()).toBe(false);
  });
});
