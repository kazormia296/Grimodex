// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  useAutoSave,
  type AutoSave,
} from "@/hooks/useAutoSave";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import { PREVIOUS_SAVE_WAIT_MS, previousSceneSave } from "./previousSceneSave";
import { DocumentMutationLeaseActiveError } from "./saveErrors";
import type { DocumentKey } from "./documentKey";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/lib/a11y/announcer", () => ({ announce: vi.fn() }));

const KEY: DocumentKey = { kind: "tree", id: "scene-1", storage: "database" };
/** 製品の自動保存の間隔。 */
const DEBOUNCE_MS = 2_000;

/** 止めたり失敗させたりできる保存。 */
function controlledSave() {
  const calls: Array<{ ok: () => void; fail: (error?: Error) => void }> = [];
  const save = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        calls.push({
          ok: () => resolve(),
          fail: (error = new Error("disk")) => reject(error),
        });
      }),
  );
  return { save, calls };
}

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function mount(save: () => Promise<void>) {
  const view = renderHook(() =>
    useAutoSave(save, DEBOUNCE_MS, { documentKey: () => KEY }),
  );
  return {
    autoSave: view.result.current as AutoSave,
    type: () => act(() => void view.result.current.schedule()),
    close: () => view.unmount(),
  };
}

/** 打った直後に画面を閉じる。 */
function typeAndClose(save: () => Promise<void>) {
  const pane = mount(save);
  pane.type();
  pane.close();
  return pane;
}

/** 読み手を 1 人立て、結果を記録する。 */
function read() {
  const abandoned = new AbortController();
  const result = { resolved: vi.fn(), rejected: vi.fn(), late: vi.fn() };
  const waiting = previousSceneSave(KEY, abandoned.signal, result.late);
  void waiting?.then(result.resolved, result.rejected);
  return { waiting, abandoned, ...result };
}

describe("閉じた画面の保存を待つ", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    _resetEditorAnalysisSchedulerForTests();
  });

  afterEach(async () => {
    discardAllAutoSaves();
    await settle();
    _resetEditorAnalysisSchedulerForTests();
    vi.useRealTimers();
  });

  it("書きかけの無い画面を閉じても、読み手は待たない", () => {
    mount(controlledSave().save).close();

    expect(read().waiting).toBeNull();
  });

  it("保存中の分が失敗し、追従が残る時は、自動の再試行まで待つ", async () => {
    const { save, calls } = controlledSave();
    const pane = mount(save);
    pane.type();
    await advance(DEBOUNCE_MS);
    pane.type();
    pane.close();
    const reader = read();
    calls[0]!.fail();
    await settle();
    expect(reader.resolved).not.toHaveBeenCalled();

    await advance(DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(2);
    expect(reader.resolved).not.toHaveBeenCalled();
    calls[1]!.ok();
    await settle();
    expect(reader.resolved).toHaveBeenCalled();
  });

  it("失敗して残りが無ければ待ちを終え、後の再試行はまた待つ", async () => {
    const { save, calls } = controlledSave();
    typeAndClose(save);
    const reader = read();
    await settle();
    calls[0]!.fail();
    await settle();
    expect(reader.resolved).toHaveBeenCalled();
    expect(read().waiting).toBeNull();

    const retry = flushAllAutoSaves();
    await settle();
    const second = read();
    await settle();
    expect(second.resolved).not.toHaveBeenCalled();
    calls[1]!.ok();
    await retry;
    await settle();
    expect(second.resolved).toHaveBeenCalled();
  });

  it("待ち始めた後に加わった再試行も、終わるまで待つ", async () => {
    const failed = controlledSave();
    typeAndClose(failed.save);
    await settle();
    failed.calls[0]!.fail();
    await settle();
    const running = controlledSave();
    typeAndClose(running.save);
    await settle();
    const reader = read();

    const retry = flushAllAutoSaves().catch(() => {});
    await settle();
    expect(failed.save).toHaveBeenCalledTimes(2);
    running.calls[0]!.fail();
    await settle();
    expect(reader.resolved).not.toHaveBeenCalled();
    failed.calls[1]!.ok();
    await retry;
    await settle();
    expect(reader.resolved).toHaveBeenCalled();
  });

  it("実行中の保存の失敗を受けて flush が書き直す間も待つ", async () => {
    const { save, calls } = controlledSave();
    const pane = mount(save);
    pane.type();
    await advance(DEBOUNCE_MS);
    pane.type();
    pane.close();
    const reader = read();
    calls[0]!.fail();
    await settle();
    await advance(DEBOUNCE_MS);
    // 背景の再試行の最中に、書き直しを約束する flush が重なる。
    const quiesce = flushAllAutoSaves({ preexistingDraft: true });
    calls[1]!.fail();
    await settle();
    expect(save).toHaveBeenCalledTimes(3);
    expect(reader.resolved).not.toHaveBeenCalled();
    calls[2]!.ok();
    await quiesce;
    await settle();
    expect(reader.resolved).toHaveBeenCalled();
  });

  it.each([
    ["外部の競合で止める（pause）", (a: AutoSave) => a.pause()],
    ["破棄する（cancel）", (a: AutoSave) => a.cancel()],
  ])("自動の再試行を%sと、待ちが終わる", async (_label, stop) => {
    const { save, calls } = controlledSave();
    const pane = mount(save);
    pane.type();
    await advance(DEBOUNCE_MS);
    pane.type();
    pane.close();
    const reader = read();
    calls[0]!.fail();
    await settle();

    act(() => stop(pane.autoSave));
    await settle();
    expect(reader.resolved).toHaveBeenCalled();
    expect(reader.rejected).not.toHaveBeenCalled();
  });

  it("自動の再試行が quarantine に当たると、上限を待たずに待ちが終わる", async () => {
    const { save, calls } = controlledSave();
    const pane = mount(save);
    pane.type();
    await advance(DEBOUNCE_MS);
    pane.type();
    pane.close();
    const reader = read();
    calls[0]!.fail();
    await settle();
    await advance(DEBOUNCE_MS);
    calls[1]!.fail(
      Object.assign(new Error("WORKSPACE_QUARANTINED: rejected"), {
        code: "WORKSPACE_QUARANTINED",
      }),
    );
    await settle();

    expect(reader.resolved).toHaveBeenCalled();
    expect(reader.rejected).not.toHaveBeenCalled();
  });

  it("lease の張り直しが続く間は待ち、上限で失敗にして、後で知らせる", async () => {
    let held = true;
    const { save: running, calls } = controlledSave();
    const save = vi.fn(async () => {
      if (save.mock.calls.length === 1) return running();
      if (held) throw new DocumentMutationLeaseActiveError();
    });
    const pane = mount(save);
    pane.type();
    await advance(DEBOUNCE_MS);
    pane.type();
    pane.close();
    const reader = read();
    calls[0]!.fail();
    await advance(PREVIOUS_SAVE_WAIT_MS);
    expect(save.mock.calls.length).toBeGreaterThan(2);
    expect(reader.resolved).not.toHaveBeenCalled();
    expect(reader.rejected).toHaveBeenCalled();

    held = false;
    await advance(DEBOUNCE_MS);
    expect(reader.late).toHaveBeenCalledTimes(1);
  });

  it("読み直しが重なっても上限は最初の待ち始めから数え、次の一続きは数え直す", async () => {
    const { save, calls } = controlledSave();
    typeAndClose(save);
    const first = read();
    await advance(PREVIOUS_SAVE_WAIT_MS - 1_000);
    first.abandoned.abort();
    const second = read();
    await advance(1_000);
    expect(second.rejected).toHaveBeenCalled();
    calls[0]!.ok();
    await settle();
    expect(second.late).toHaveBeenCalledTimes(1);

    // 読み手が皆やめた一続きの期限は残さない。
    typeAndClose(save);
    const third = read();
    third.abandoned.abort();
    await settle();
    calls[1]!.ok();
    await settle();
    await advance(PREVIOUS_SAVE_WAIT_MS);
    typeAndClose(save);
    const fourth = read();
    await advance(PREVIOUS_SAVE_WAIT_MS - 1);
    expect(fourth.rejected).not.toHaveBeenCalled();
  });

  it("捨てた読込みは resolve し、後の通知も失敗も受けない", async () => {
    const { save, calls } = controlledSave();
    typeAndClose(save);
    const before = read();
    before.abandoned.abort();
    await settle();
    expect(before.resolved).toHaveBeenCalled();

    const after = read();
    await advance(PREVIOUS_SAVE_WAIT_MS);
    after.abandoned.abort();
    calls[0]!.ok();
    await settle();
    expect(before.rejected).not.toHaveBeenCalled();
    expect(after.late).not.toHaveBeenCalled();
  });
});
