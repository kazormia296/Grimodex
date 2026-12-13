import { expect, it } from "vitest";
import {
  isGridBeatMutationRunning,
  isGridBeatPending,
  runGridBeatMutation,
} from "@/features/editor/beat/gridBeatMutationQueue";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";

it("Grid 先で AI を開始できないときの案内は計画 317 の承認文と一致する", () => {
  expect(ja.inlineAi.gridBeatPending).toBe(
    "グリッドのビート編集が終わっていません。保存または取り消しが完了してから、もう一度 AI をお試しください。",
  );
  expect(en.inlineAi.gridBeatPending).toBe(
    "A beat edit is pending in the grid. Once saving or cancellation finishes, try AI again.",
  );
});

it("保存列の順は場面単位、書込みの印は受理された世代だけ", async () => {
  const previous = getCurrentWorkspaceIdentity();
  const old = { path: "dummy", openRevision: 1 };
  const next = { ...old, openRevision: 2 };
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  setCurrentWorkspaceIdentity(old);
  const first = runGridBeatMutation("s", async () => {
    events.push("first");
    await gate;
  });
  const second = runGridBeatMutation("s", async () => {
    events.push("second");
    throw new Error("write failed");
  });
  expect.soft(isGridBeatPending("s")).toBe(true);
  setCurrentWorkspaceIdentity(next);
  expect.soft(isGridBeatPending("s")).toBe(false);
  const last = runGridBeatMutation("s", async () => {
    events.push("last");
    expect(isGridBeatMutationRunning("s")).toBe(true);
    expect(isGridBeatPending("s")).toBe(true);
    setCurrentWorkspaceIdentity(old);
    expect.soft(isGridBeatPending("s")).toBe(false);
  });
  try {
    release();
    await first;
    await expect(second).rejects.toThrow("write failed");
    await last;
    await Promise.resolve();
    expect(isGridBeatMutationRunning("s")).toBe(false);
    setCurrentWorkspaceIdentity(next);
    expect(isGridBeatPending("s")).toBe(false);
    expect(events).toEqual(["first", "second", "last"]);
  } finally {
    setCurrentWorkspaceIdentity(previous);
  }
});
