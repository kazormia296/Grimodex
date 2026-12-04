import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAgentRunHeartbeat } from "./agentRunHeartbeat.js";

const intervalMs = 30_000;
const tick = () => vi.advanceTimersByTimeAsync(intervalMs);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("30 秒ごとに全 Run を更新し、二重に開始せず、対象が空になれば止まる", async () => {
  let live = ["run-1", "run-2"];
  const touch = vi.fn(async () => {});
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => live,
    touch,
  });

  heartbeat.ensureStarted();
  heartbeat.ensureStarted();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(intervalMs - 1);
  expect(touch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await tick();
  expect(touch.mock.calls).toEqual([
    ["run-1"],
    ["run-2"],
    ["run-1"],
    ["run-2"],
  ]);

  live = [];
  await tick();
  expect(vi.getTimerCount()).toBe(0);
  live = ["run-3"];
  await tick();
  expect(touch).toHaveBeenCalledTimes(4);
});

it("明示停止を繰り返しても安全で、次の周期を実行しない", async () => {
  const touch = vi.fn(async () => {});
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => ["run-1"],
    touch,
  });

  heartbeat.ensureStarted();
  await tick();
  heartbeat.stop();
  heartbeat.stop();
  expect(vi.getTimerCount()).toBe(0);
  await tick();
  expect(touch).toHaveBeenCalledTimes(1);
});

it("前の周期の更新が完了するまで次の周期を飛ばす", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const touch = vi.fn(async () => {}).mockImplementationOnce(() => pending);
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => ["run-1", "run-2"],
    touch,
  });

  heartbeat.ensureStarted();
  await tick();
  expect(touch.mock.calls).toEqual([["run-1"], ["run-2"]]);
  await vi.advanceTimersByTimeAsync(intervalMs * 2);
  expect(touch).toHaveBeenCalledTimes(2);
  release();
  await tick();
  expect(touch.mock.calls.slice(2)).toEqual([["run-1"], ["run-2"]]);
});

it("更新が未解決のままでも対象が空になった周期でタイマーを止める", async () => {
  let live = ["run-1"];
  const touch = vi.fn(() => new Promise<void>(() => {}));
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => live,
    touch,
  });

  heartbeat.ensureStarted();
  await tick();
  expect(touch).toHaveBeenCalledExactlyOnceWith("run-1");

  live = [];
  await tick();
  expect(vi.getTimerCount()).toBe(0);
  expect(touch).toHaveBeenCalledTimes(1);
});

it("停止後は旧周期の更新を待たずに再開し、旧周期の完了後も新周期の重複を防ぐ", async () => {
  let rejectOld!: (error: Error) => void;
  const old = new Promise<void>((_, reject) => {
    rejectOld = reject;
  });
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  let live = ["run-1"];
  const touch = vi
    .fn(async () => {})
    .mockImplementationOnce(() => old)
    .mockImplementationOnce(() => current);
  const onError = vi.fn();
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => live,
    touch,
    onError,
  });

  heartbeat.ensureStarted();
  await tick();
  expect(touch).toHaveBeenCalledExactlyOnceWith("run-1");
  heartbeat.stop();

  live = ["run-2"];
  heartbeat.ensureStarted();
  await tick();
  expect(touch.mock.calls).toEqual([["run-1"], ["run-2"]]);

  rejectOld(new Error("旧周期の更新失敗"));
  await tick();
  expect(touch).toHaveBeenCalledTimes(2);
  expect(onError).not.toHaveBeenCalled();

  releaseCurrent();
  await tick();
  expect(touch.mock.calls.slice(2)).toEqual([["run-2"]]);
});

it("更新失敗を Run とメッセージごとに一度だけ通知し、成功後は再通知する", async () => {
  const first = new Error("一つ目のエラー");
  const second = new Error("二つ目のエラー");
  const touch = vi.fn(async (_runId: string) => {});
  const onError = vi.fn();
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => ["run-1", "run-2"],
    touch,
    onError,
  });

  heartbeat.ensureStarted();
  touch.mockImplementationOnce(() => {
    throw first;
  });
  await tick();
  expect(touch.mock.calls).toEqual([["run-1"], ["run-2"]]);

  touch.mockRejectedValueOnce(second).mockRejectedValueOnce(first);
  await tick();
  touch.mockRejectedValueOnce(new Error(first.message));
  await tick();
  expect(onError.mock.calls).toEqual([
    ["run-1", first],
    ["run-1", second],
    ["run-2", first],
  ]);

  await tick();
  touch.mockRejectedValueOnce(first);
  await tick();
  expect(onError).toHaveBeenCalledTimes(4);
  expect(onError).toHaveBeenLastCalledWith("run-1", first);
});

it("停止後に同じ Run の更新が同じ理由で失敗したら再通知する", async () => {
  const error = new Error("更新失敗");
  const touch = vi.fn(async () => {
    throw error;
  });
  const onError = vi.fn();
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => ["run-1"],
    touch,
    onError,
  });

  heartbeat.ensureStarted();
  await tick();
  expect(onError).toHaveBeenCalledExactlyOnceWith("run-1", error);
  heartbeat.stop();
  heartbeat.ensureStarted();
  await tick();
  expect(onError.mock.calls).toEqual([
    ["run-1", error],
    ["run-1", error],
  ]);
});

it("タイマーがプロセスの終了を妨げない", () => {
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
  const heartbeat = createAgentRunHeartbeat({
    intervalMs,
    listLiveRunIds: () => ["run-1"],
    touch: async () => {},
  });

  heartbeat.ensureStarted();
  expect(setIntervalSpy.mock.results[0]?.value.hasRef()).toBe(false);
});
