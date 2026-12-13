import { expect, it, vi } from "vitest";
import {
  runGridBeatMutation,
  subscribeGridBeatIdle,
} from "@/features/editor/beat/gridBeatMutationQueue";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

it("保存列の最後の成功・失敗で、作成時の世代の未解除の購読だけを一度呼ぶ", async () => {
  const previous = getCurrentWorkspaceIdentity();
  const old = { path: "dummy", openRevision: 1 };
  const next = { ...old, openRevision: 2 };
  const idle = vi.fn();
  const detached = vi.fn();
  const other = vi.fn();
  setCurrentWorkspaceIdentity(old);
  const off = subscribeGridBeatIdle("s", idle);
  const unsubscribe = subscribeGridBeatIdle("s", detached);
  const first = runGridBeatMutation("s", async () => {});
  const last = runGridBeatMutation("s", async () => {
    expect(idle).not.toHaveBeenCalled();
    throw new Error("failed");
  });
  unsubscribe();
  setCurrentWorkspaceIdentity(next);
  const offNext = subscribeGridBeatIdle("s", other);
  try {
    await first;
    await expect(last).rejects.toThrow("failed");
    expect(idle).toHaveBeenCalledOnce();
    expect(detached).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    await runGridBeatMutation("s", async () => {});
    await Promise.resolve();
    expect(other).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledOnce();
  } finally {
    off();
    offNext();
    setCurrentWorkspaceIdentity(previous);
  }
});
