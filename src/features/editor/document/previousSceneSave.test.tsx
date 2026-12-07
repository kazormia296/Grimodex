// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  pendingRetiringSaves,
  useAutoSave,
} from "@/hooks/useAutoSave";
import { PREVIOUS_SAVE_WAIT_MS, previousSceneSave } from "./previousSceneSave";
import type { DocumentKey } from "./documentKey";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/lib/a11y/announcer", () => ({ announce: vi.fn() }));

const KEY: DocumentKey = { kind: "tree", id: "scene-1", storage: "database" };

/** 止めたり失敗させたりできる保存。 */
function controlledSave() {
  const calls: Array<{ ok: () => void; fail: () => void }> = [];
  const save = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        calls.push({
          ok: () => resolve(),
          fail: () => reject(new Error("disk")),
        });
      }),
  );
  return { save, calls };
}

/** 打った直後に画面を閉じる。 */
function typeAndClose(save: () => Promise<void>) {
  const view = renderHook(() =>
    useAutoSave(save, 60_000, { documentKey: () => KEY }),
  );
  act(() => void view.result.current.schedule());
  view.unmount();
}

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));

describe("閉じた画面の保存を待つ", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    discardAllAutoSaves();
    vi.useRealTimers();
  });

  it("取り外し時の保存が失敗した後の再試行も、終わるまで待つ", async () => {
    const { save, calls } = controlledSave();
    typeAndClose(save);
    expect(pendingRetiringSaves(KEY)).not.toBeNull();
    await settle();
    calls[0]!.fail();
    await settle();
    // 失敗して誰も書いていない間は待たない（確定している行を読む）。
    expect(pendingRetiringSaves(KEY)).toBeNull();

    const retry = flushAllAutoSaves();
    await settle();
    const done = vi.fn();
    void pendingRetiringSaves(KEY)!.then(done);
    await settle();
    expect(done).not.toHaveBeenCalled();
    calls[1]!.ok();
    await retry;
    await settle();
    expect(done).toHaveBeenCalled();
    expect(pendingRetiringSaves(KEY)).toBeNull();
  });

  it("待っている間に読み直しが重なっても、上限は最初の待ち始めから数える", async () => {
    const { save, calls } = controlledSave();
    typeAndClose(save);
    const late = vi.fn();
    const first = vi.fn();
    const second = vi.fn();
    previousSceneSave(KEY, late)!.then(undefined, first);
    await act(() => vi.advanceTimersByTimeAsync(PREVIOUS_SAVE_WAIT_MS - 1_000));
    previousSceneSave(KEY, late)!.then(undefined, second);
    await act(() => vi.advanceTimersByTimeAsync(1_000));

    expect(first).toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
    calls[0]!.ok();
    await settle();
    expect(late).toHaveBeenCalledTimes(2);
    expect(previousSceneSave(KEY, late)).toBeNull();
  });

  it("書きかけの無い画面を閉じても、読み手は待たない", () => {
    const { save } = controlledSave();
    renderHook(() =>
      useAutoSave(save, 60_000, { documentKey: () => KEY }),
    ).unmount();

    expect(previousSceneSave(KEY, vi.fn())).toBeNull();
  });
});
