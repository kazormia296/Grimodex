// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  claimCenterBody,
  isCenterBodyClaimed,
  isCenterBodyTakenOver,
  registerDetailBodySave,
  saveDetailBodies,
  subscribeCenterBodyClaims,
} from "./centerBodyClaims";
import { useCenterBodyPaneClaims } from "./useCenterBodyPaneClaims";
import {
  keepMineInStandaloneEditor,
  registerStandaloneKeepMine,
} from "./standaloneKeepMine";

const claimed = (id: string) => isCenterBodyClaimed("codex", id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("中央の登録", () => {
  it("面ごとに数え、全部解けるまで残る。解除は 1 回だけ数える", () => {
    const listener = vi.fn();
    const stop = subscribeCenterBodyClaims(listener);
    const first = claimCenterBody("codex", "count");
    const second = claimCenterBody("codex", "count");
    first.release();
    first.release();
    expect(claimed("count")).toBe(true);
    second.release();
    expect(claimed("count")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(4);
    stop();
  });

  it("読み始めた中央の数は別に持つ。読まずに下ろした登録は数えない", () => {
    const takenOver = () => isCenterBodyTakenOver("codex", "take");
    const unread = claimCenterBody("codex", "take");
    const reading = claimCenterBody("codex", "take");
    expect(takenOver()).toBe(false);
    unread.release();
    unread.takeOver();
    expect(takenOver()).toBe(false);
    reading.takeOver();
    reading.takeOver();
    expect(takenOver()).toBe(true);
    reading.release();
    expect(takenOver()).toBe(false);
  });
});

describe("詳細欄の保存の登録", () => {
  it("登録が無ければ待たない", () => {
    expect(saveDetailBodies("codex", "none")).toBeNull();
  });

  it("外れた欄の保存は、決着するまで待てる。失敗は呼び手に伝える", async () => {
    let fail!: (error: Error) => void;
    const save = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const retire = registerDetailBodySave("codex", "retired", save);
    retire();
    const waiting = saveDetailBodies("codex", "retired");
    expect(waiting).not.toBeNull();
    // 外れた後は、始めた保存を待つだけで、もう一度は保存しない。
    expect(save).toHaveBeenCalledTimes(1);
    fail(new Error("disk is full"));
    await expect(waiting).rejects.toThrow("disk is full");
    await settle();
    expect(saveDetailBodies("codex", "retired")).toBeNull();
  });
});

describe("pane の読込みの試行ごとの登録", () => {
  const flushPane = async () => {};
  const claimsOf = () => renderHook(() => useCenterBodyPaneClaims(flushPane));
  const codex = (id: string) => ({ kind: "codex" as const, id });

  it("古い試行は、後の試行が扱った登録を下ろさない", () => {
    const hook = claimsOf();
    const older = hook.result.current(codex("same"));
    const newer = hook.result.current(codex("same"));
    older.abandon();
    older.fail();
    expect(claimed("same")).toBe(true);
    newer.abandon();
    expect(claimed("same")).toBe(false);
    hook.unmount();
  });

  it("次の項目に進むまで前の項目を持ち、戻った試行は前の登録を残す", () => {
    const hook = claimsOf();
    hook.result.current(codex("previous")).commit();
    const next = hook.result.current(codex("next"));
    expect(claimed("previous")).toBe(true);
    // 切替え前の保存が失敗した。
    next.abandon();
    expect(claimed("previous")).toBe(true);
    expect(claimed("next")).toBe(false);
    hook.result.current(null).commit();
    expect(claimed("previous")).toBe(false);
    hook.unmount();
  });

  it("読み込まないと決めた時は戻り先の登録を残し、読込みの失敗では下ろす", () => {
    const hook = claimsOf();
    hook.result.current(codex("kept")).commit();
    // 詳細欄を保存できず、commit せずに終わる試行。
    const blocked = hook.result.current(codex("blocked"));
    blocked.abandon();
    expect(claimed("kept")).toBe(true);
    expect(claimed("blocked")).toBe(false);
    const broken = hook.result.current(codex("broken"));
    broken.commit();
    broken.abandon();
    expect(claimed("broken")).toBe(true);
    broken.fail();
    expect(claimed("broken")).toBe(false);
    hook.unmount();
  });

  it("種類が違えば、同じ id でも別の項目として持つ", () => {
    const hook = claimsOf();
    hook.result.current(codex("shared")).commit();
    expect(isCenterBodyClaimed("snippet", "shared")).toBe(false);
    hook.result.current({ kind: "snippet", id: "shared" }).commit();
    expect(isCenterBodyClaimed("codex", "shared")).toBe(false);
    expect(isCenterBodyClaimed("snippet", "shared")).toBe(true);
    hook.result.current(null).commit();
    expect(isCenterBodyClaimed("snippet", "shared")).toBe(false);
    hook.unmount();
  });

  it("pane が外れた時は、保存を待ってから下ろす", async () => {
    const hook = claimsOf();
    hook.result.current(codex("unmounted")).commit();
    hook.unmount();
    expect(claimed("unmounted")).toBe(true);
    await act(settle);
    expect(claimed("unmounted")).toBe(false);
  });
});

describe("帯の「自分の版を残す」の届き先", () => {
  it("最後に登録した面に届き、その面が外れたら残る面に戻る", async () => {
    const key = { kind: "codex", id: "keep", phaseId: null } as const;
    const left = vi.fn(async () => {});
    const right = vi.fn(async () => {});
    const stopLeft = registerStandaloneKeepMine(key, left);
    const stopRight = registerStandaloneKeepMine(key, right);
    await keepMineInStandaloneEditor(key);
    expect([left.mock.calls.length, right.mock.calls.length]).toEqual([0, 1]);
    stopRight();
    await keepMineInStandaloneEditor(key);
    expect([left.mock.calls.length, right.mock.calls.length]).toEqual([1, 1]);
    stopLeft();
    await keepMineInStandaloneEditor(key);
    expect([left.mock.calls.length, right.mock.calls.length]).toEqual([1, 1]);
  });

  it("広い表示の中央があれば、登録の順に依らずそちらに届き、外れたらタブに戻る", async () => {
    const key = { kind: "codex", id: "keep-wide", phaseId: null } as const;
    const calls: string[] = [];
    const face = (name: string) => async () => {
      calls.push(name);
    };
    const delivered = async () => {
      calls.length = 0;
      await keepMineInStandaloneEditor(key);
      return calls.join();
    };
    const stopWide = registerStandaloneKeepMine(key, face("wide"), true);
    const stopTab = registerStandaloneKeepMine(key, face("tab"));
    expect(await delivered()).toBe("wide");
    // タブが後から登録し直しても同じ。
    stopTab();
    const stopTabAgain = registerStandaloneKeepMine(key, face("tab"));
    expect(await delivered()).toBe("wide");
    stopWide();
    expect(await delivered()).toBe("tab");
    // 広い表示が後から登録した順。
    const stopWideAgain = registerStandaloneKeepMine(key, face("wide"), true);
    expect(await delivered()).toBe("wide");
    stopWideAgain();
    stopTabAgain();
    expect(await delivered()).toBe("");
  });

  it("未保存の面を先に選び、その中は広い表示、次に最後に登録した面", async () => {
    const key = { kind: "codex", id: "keep-unsaved", phaseId: null } as const;
    const unsaved = new Set<string>();
    const calls: string[] = [];
    const register = (name: string, wide: boolean) =>
      registerStandaloneKeepMine(
        key,
        async () => {
          calls.push(name);
        },
        wide,
        () => unsaved.has(name),
      );
    const delivered = async () => {
      calls.length = 0;
      await keepMineInStandaloneEditor(key);
      return calls.join();
    };
    const stops = [
      register("tabA", false),
      register("wide", true),
      register("tabB", false),
    ];
    expect(await delivered()).toBe("wide");
    // 状態は呼ぶ時点で読む（登録し直さない）。
    unsaved.add("tabA");
    expect(await delivered()).toBe("tabA");
    unsaved.add("tabB");
    expect(await delivered()).toBe("tabB");
    unsaved.add("wide");
    expect(await delivered()).toBe("wide");
    unsaved.clear();
    expect(await delivered()).toBe("wide");
    for (const stop of stops) stop();
  });
});
