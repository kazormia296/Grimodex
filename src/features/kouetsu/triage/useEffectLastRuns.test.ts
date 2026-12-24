// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup, waitFor } from "@testing-library/react";
import { usePostEffectRunStore } from "@/features/post-effect/runStore";
import type { PostEffectRun } from "@/features/post-effect/types";

// api をモックして IPC を切り離す。
const listPostEffectRuns = vi.fn();
vi.mock("@/features/post-effect/api", () => ({
  listPostEffectRuns: (...args: unknown[]) => listPostEffectRuns(...args),
}));

import { useTreeStore } from "@/features/tree/treeStore";
import {
  useEffectLastRuns,
  EFFECT_LAST_RUN_TARGETS,
} from "./useEffectLastRuns";

function makeRun(over: Partial<PostEffectRun>): PostEffectRun {
  return {
    id: "run-1",
    projectId: "p1",
    effectType: "review",
    scopeType: "project",
    scopeTargetId: null,
    model: "test-model",
    promptVersion: "v1",
    inputHash: null,
    status: "completed",
    summary: null,
    errorMessage: null,
    startedAt: "2026-07-06T00:00:00.000Z",
    completedAt: "2026-07-06T00:01:00.000Z",
    ...over,
  };
}

/** effectType ごとに completedAt を変えた completed run を 1 件返すモック。 */
function mockOneCompletedPerEffect(): void {
  listPostEffectRuns.mockImplementation(
    async (params: { effectType: string }) => [
      makeRun({
        effectType: params.effectType as PostEffectRun["effectType"],
        completedAt: `2026-07-06T01:00:00.000Z#${params.effectType}`,
      }),
    ],
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useTreeStore.setState({ projectId: "p1" });
  usePostEffectRunStore.setState({ runs: {} });
});

afterEach(() => cleanup());

describe("useEffectLastRuns", () => {
  it("8 観点それぞれに listPostEffectRuns を projectId + effectType + limit で呼ぶ", async () => {
    mockOneCompletedPerEffect();
    const { result } = renderHook(() => useEffectLastRuns());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(listPostEffectRuns).toHaveBeenCalledTimes(8);
    for (const effect of EFFECT_LAST_RUN_TARGETS) {
      expect(listPostEffectRuns).toHaveBeenCalledWith({
        projectId: "p1",
        effectType: effect,
        limit: 10,
      });
      expect(result.current.lastRuns[effect]).toBe(
        `2026-07-06T01:00:00.000Z#${effect}`,
      );
    }
    // 生のまま 8 キー（consistency 系を畳まない）
    expect(Object.keys(result.current.lastRuns)).toHaveLength(8);
  });

  it("整合性の失敗行も返し、最終完了日時は完了行から選ぶ", async () => {
    const done = makeRun({ effectType: "consistency" });
    const failed = makeRun({
      id: "run-2",
      effectType: "consistency",
      status: "failed",
      startedAt: "2026-07-06T00:02:00.000Z",
      completedAt: "2026-07-06T00:03:00.000Z",
    });
    const intra = makeRun({
      id: "run-3",
      effectType: "intra_scene_consistency",
    });
    listPostEffectRuns.mockImplementation(async ({ effectType }) => {
      if (effectType === "consistency") return [failed, done];
      if (effectType === "intra_scene_consistency") return [intra];
      return [makeRun({ effectType })];
    });
    const { result } = renderHook(() => useEffectLastRuns());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.consistencyRuns).toEqual([failed, done, intra]);
    expect(result.current.lastRuns.consistency).toBe(done.completedAt);
    expect(listPostEffectRuns).toHaveBeenCalledTimes(8);
  });

  it("影響の部分失敗もタイルに返し、最終完了日時は変えない", async () => {
    const done = makeRun({ effectType: "impact_review" });
    const failed = makeRun({
      id: "run-2",
      effectType: "impact_review",
      status: "failed",
      startedAt: "2026-07-06T00:02:00.000Z",
      completedAt: "2026-07-06T00:03:00.000Z",
    });
    listPostEffectRuns.mockImplementation(async ({ effectType }) =>
      effectType === "impact_review" ? [failed, done] : [],
    );
    const { result } = renderHook(() => useEffectLastRuns());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.impactRuns).toEqual([failed, done]);
    expect(result.current.lastRuns.impact_review).toBe(done.completedAt);
    expect(result.current.consistencyRuns).toEqual([]);
  });

  it("部分失敗から履歴の再取得まで古い影響の完了行を戻さない", async () => {
    mockOneCompletedPerEffect();
    const { result } = renderHook(() => useEffectLastRuns());
    await waitFor(() => expect(result.current.impactRuns).toHaveLength(1));
    // 失敗前に開始した再取得が、終端の通知より遅く返る。
    act(() => result.current.refresh());
    const store = usePostEffectRunStore.getState();
    act(() => {
      store.begin({
        runId: "impact-2",
        projectId: "p1",
        effectType: "impact_review",
        scopeType: "project",
        scopeTargetId: null,
      });
      store.complete("impact-2", 0, "1/2");
    });
    expect(result.current.impactRuns).toEqual([]);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.impactRuns).toEqual([]);
    expect(listPostEffectRuns).toHaveBeenCalledTimes(16);
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.impactRuns).toHaveLength(1));
  });

  it("入力鍵が null の整合性チェックも完了日時を表示する", async () => {
    const run = makeRun({ effectType: "consistency", inputHash: null });
    listPostEffectRuns.mockImplementation(async ({ effectType }) =>
      effectType === "consistency" ? [run] : [],
    );
    const { result } = renderHook(() => useEffectLastRuns());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.lastRuns.consistency).toBe(run.completedAt);
  });

  it("completed 以外が混ざる配列では最初の completed の completedAt を選ぶ", async () => {
    listPostEffectRuns.mockImplementation(
      async (params: { effectType: string }) => {
        if (params.effectType !== "typo_detection") return [];
        // started_at 降順（実 API と同じ）: running → failed → completed(新) → completed(旧)
        return [
          makeRun({ id: "r4", status: "running", completedAt: null }),
          makeRun({ id: "r3", status: "failed", completedAt: null }),
          makeRun({
            id: "r2",
            status: "completed",
            completedAt: "2026-07-06T09:00:00.000Z",
          }),
          makeRun({
            id: "r1",
            status: "completed",
            completedAt: "2026-07-05T09:00:00.000Z",
          }),
        ];
      },
    );
    const { result } = renderHook(() => useEffectLastRuns());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.lastRuns.typo_detection).toBe(
      "2026-07-06T09:00:00.000Z",
    );
    // completed の無い観点はキーごと入らない
    expect(result.current.lastRuns.review).toBeUndefined();
  });

  it("失敗した effect は undefined のまま、他の結果は活きる（throw しない）", async () => {
    listPostEffectRuns.mockImplementation(
      async (params: { effectType: string }) => {
        if (params.effectType === "review") throw new Error("ipc failed");
        return [
          makeRun({
            effectType: params.effectType as PostEffectRun["effectType"],
          }),
        ];
      },
    );
    const { result } = renderHook(() => useEffectLastRuns());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.lastRuns.review).toBeUndefined();
    expect(result.current.lastRuns.typo_detection).toBe(
      "2026-07-06T00:01:00.000Z",
    );
    expect(Object.keys(result.current.lastRuns)).toHaveLength(7);
  });

  it("refresh() で再取得し、更新後の値が反映される", async () => {
    mockOneCompletedPerEffect();
    const { result } = renderHook(() => useEffectLastRuns());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(listPostEffectRuns).toHaveBeenCalledTimes(8);

    listPostEffectRuns.mockImplementation(async () => [
      makeRun({ completedAt: "2026-07-06T12:00:00.000Z" }),
    ]);
    act(() => result.current.refresh());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(listPostEffectRuns).toHaveBeenCalledTimes(16);
    expect(result.current.lastRuns.review).toBe("2026-07-06T12:00:00.000Z");
  });

  it("projectId が空なら何もしない", async () => {
    useTreeStore.setState({ projectId: "" });
    const { result } = renderHook(() => useEffectLastRuns());

    // フェッチが走らないので loading は false のまま
    expect(result.current.loading).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(listPostEffectRuns).not.toHaveBeenCalled();
    expect(result.current.lastRuns).toEqual({});
  });

  it("アンマウント後に解決しても setState しない（エラーを出さない）", async () => {
    let resolve!: (runs: PostEffectRun[]) => void;
    listPostEffectRuns.mockImplementation(
      () =>
        new Promise<PostEffectRun[]>((r) => {
          resolve = r;
        }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { unmount } = renderHook(() => useEffectLastRuns());
      unmount();
      await act(async () => {
        resolve([makeRun({})]);
        await Promise.resolve();
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
