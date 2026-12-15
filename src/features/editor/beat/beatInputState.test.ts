// @vitest-environment happy-dom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _beatInputStateCountsForTests,
  beatInputKey,
  beatInputScope,
  beatInputState,
  subscribeBeatInput,
} from "./beatInputState";
import {
  _resetGridBeatMutationQueueForTests,
  gridBeatScope,
  isGridBeatPending,
  runGridBeatMutation,
  useGridBeatDraft,
} from "./gridBeatMutationQueue";
import {
  getLoadedProjectId,
  publishCurrentProjectId,
} from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

type Draft = { identity: string; generation: number; dirty: boolean };
type Field = ReturnType<typeof useGridBeatDraft>;

const WS_A = { path: "dummy-a", openRevision: 1 };
const WS_B = { path: "dummy-b", openRevision: 1 };

let restore = {
  workspace: getCurrentWorkspaceIdentity(),
  project: getLoadedProjectId(),
};

beforeEach(() => {
  restore = {
    workspace: getCurrentWorkspaceIdentity(),
    project: getLoadedProjectId(),
  };
  setCurrentWorkspaceIdentity(WS_A);
  publishCurrentProjectId("p1");
  _resetGridBeatMutationQueueForTests();
});

afterEach(async () => {
  cleanup();
  _resetGridBeatMutationQueueForTests();
  await drain();
  setCurrentWorkspaceIdentity(restore.workspace);
  publishCurrentProjectId(restore.project);
});

/** 同期の後に待っている microtask を流す。 */
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** 保存の完了を試験が決める門。 */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const draftAt = (identity: string): Draft => ({
  identity,
  generation: 0,
  dirty: false,
});

const failing = async (): Promise<void> => {
  throw new Error("write failed");
};

/** 実の useGridBeatDraft を欄として載せる。draft は呼ぶ側が持ち、同じ object を書き換える。 */
function mount(sceneId: string, draft: Draft, editing = false) {
  const hook = renderHook(
    ({ on }: { on: boolean }) => useGridBeatDraft(sceneId, draft, on),
    { initialProps: { on: editing } },
  );
  return {
    field: hook.result.current,
    setEditing: (on: boolean) => hook.rerender({ on }),
  };
}

const stateOf = (sceneId: string) => beatInputState(beatInputScope(), sceneId);
const activeOf = (sceneId: string) => stateOf(sceneId).active;

/** 稿を書き換え、実の update で印を付ける。 */
function dirty(draft: Draft, field: Field, generation: number): void {
  draft.dirty = true;
  draft.generation = generation;
  field.update();
}

/** 保存が成功して稿が無くなった後の settled。 */
function settle(draft: Draft, field: Field): void {
  draft.dirty = false;
  field.settled();
}

/** 取り消しの後の cancel。 */
function cancelDraft(draft: Draft, field: Field): void {
  draft.dirty = false;
  field.cancel();
}

describe("印と保存列の末尾で active が決まる", () => {
  it("欄の稿が残る間は active で、取り消しで解除する", () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    expect(activeOf("s")).toBe(false);
    dirty(draft, field, 1);
    expect(activeOf("s")).toBe(true);
    expect(isGridBeatPending("s")).toBe(true);
    cancelDraft(draft, field);
    expect(activeOf("s")).toBe(false);
    expect(isGridBeatPending("s")).toBe(false);
  });

  it("保存列の末尾が残る間は active で、完了で解除する", async () => {
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    expect(activeOf("s")).toBe(true);
    g.open();
    await run;
    await drain();
    expect(activeOf("s")).toBe(false);
  });

  it("欄の印が先に消えても、末尾が消えるまで active", async () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    settle(draft, field);
    expect(activeOf("s")).toBe(true);
    g.open();
    await run;
    await drain();
    expect(activeOf("s")).toBe(false);
  });

  it("末尾が先に消えても、欄の印が消えるまで active", async () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    g.open();
    await run;
    await drain();
    expect(activeOf("s")).toBe(true);
    settle(draft, field);
    expect(activeOf("s")).toBe(false);
  });

  it("保存が失敗して取り消していなければ active のまま、取り消しで解除する", async () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    await expect(
      runGridBeatMutation("s", failing).finally(() => field.settled()),
    ).rejects.toThrow("write failed");
    await drain();
    expect(activeOf("s")).toBe(true);
    cancelDraft(draft, field);
    expect(activeOf("s")).toBe(false);
  });

  it("保存が失敗した後に成功すれば解除する", async () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    await expect(
      runGridBeatMutation("s", failing).finally(() => field.settled()),
    ).rejects.toThrow("write failed");
    await drain();
    expect(activeOf("s")).toBe(true);
    dirty(draft, field, 2);
    await runGridBeatMutation("s", async () => {});
    settle(draft, field);
    await drain();
    expect(activeOf("s")).toBe(false);
  });

  it("同じ場面に欄が 2 つあれば、両方が消えるまで active", () => {
    const d1 = draftAt("d1");
    const d2 = draftAt("d2");
    const f1 = mount("s", d1).field;
    const f2 = mount("s", d2).field;
    dirty(d1, f1, 1);
    dirty(d2, f2, 1);
    cancelDraft(d1, f1);
    expect(activeOf("s")).toBe(true);
    cancelDraft(d2, f2);
    expect(activeOf("s")).toBe(false);
  });

  it("古い末尾が完了しても、後続の末尾が残れば active", async () => {
    const g1 = gate();
    const g2 = gate();
    const first = runGridBeatMutation("s", () => g1.opened);
    const second = runGridBeatMutation("s", () => g2.opened);
    g1.open();
    await first;
    await drain();
    expect(activeOf("s")).toBe(true);
    g2.open();
    await second;
    await drain();
    expect(activeOf("s")).toBe(false);
  });

  it("古い末尾が完了しても、後から付いた欄の印が残れば active", async () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    dirty(draft, field, 1);
    g.open();
    await run;
    await drain();
    expect(activeOf("s")).toBe(true);
    settle(draft, field);
    expect(activeOf("s")).toBe(false);
  });

  it("変換中の印は、変換の開始で付き、稿が無ければ終了で外れる", () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    field.composition.onCompositionStart();
    expect(activeOf("s")).toBe(true);
    field.composition.onCompositionEnd();
    expect(activeOf("s")).toBe(false);
  });

  it("編集が終わると、稿が無い欄の変換の印は外れる", () => {
    const draft = draftAt("d1");
    const { field, setEditing } = mount("s", draft, true);
    field.composition.onCompositionStart();
    expect(activeOf("s")).toBe(true);
    setEditing(false);
    expect(activeOf("s")).toBe(false);
  });

  it("編集が終わっても、稿のある欄の印は残る", () => {
    const draft = draftAt("d1");
    const { field, setEditing } = mount("s", draft, true);
    dirty(draft, field, 1);
    setEditing(false);
    expect(activeOf("s")).toBe(true);
    cancelDraft(draft, field);
    expect(activeOf("s")).toBe(false);
  });
});

describe("作業場・作品が変わった後の印", () => {
  it("旧い作業場の欄の印は、新しい作業場の問い合わせでは数えず、取り置いた旧い scope では数える", () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const old = beatInputScope();
    setCurrentWorkspaceIdentity(WS_B);
    expect(activeOf("s")).toBe(false);
    expect(isGridBeatPending("s")).toBe(false);
    expect(beatInputState(old, "s").active).toBe(true);
  });

  it("旧い作業場の保存列の末尾も、新しい scope では数えず、旧い scope では数える", async () => {
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    const old = beatInputScope();
    setCurrentWorkspaceIdentity(WS_B);
    expect(activeOf("s")).toBe(false);
    expect(beatInputState(old, "s").active).toBe(true);
    g.open();
    await run;
    await drain();
    expect(beatInputState(old, "s").active).toBe(false);
  });

  it("作品が変わった後も、旧い作品の印は新しい作品の問い合わせで数えない", () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const old = beatInputScope();
    publishCurrentProjectId("p2");
    expect(activeOf("s")).toBe(false);
    expect(beatInputState(old, "s").active).toBe(true);
  });

  it("新しい scope の同じ場面 ID は別の場面として数える", () => {
    const d1 = draftAt("d1");
    const f1 = mount("s", d1).field;
    dirty(d1, f1, 1);
    const old = beatInputScope();
    setCurrentWorkspaceIdentity(WS_B);
    const d2 = draftAt("d2");
    const f2 = mount("s", d2).field;
    dirty(d2, f2, 1);
    expect(activeOf("s")).toBe(true);
    expect(beatInputState(old, "s").active).toBe(true);
    cancelDraft(d2, f2);
    expect(activeOf("s")).toBe(false);
    expect(beatInputState(old, "s").active).toBe(true);
  });
});

describe("番号（revision）", () => {
  it("印の追加と解除で番号が進み、変化のない場面は同じ値を返す", () => {
    const scope = beatInputScope();
    expect(beatInputState(scope, "s").revision).toBe(0);
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    expect(beatInputState(scope, "s").revision).toBe(0);
    dirty(draft, field, 1);
    const added = beatInputState(scope, "s").revision;
    expect(added).toBeGreaterThan(0);
    expect(beatInputState(scope, "s").revision).toBe(added);
    settle(draft, field);
    expect(beatInputState(scope, "s").revision).toBeGreaterThan(added);
  });

  it("別の場面・別の作業場の変化では、取り置いた scope の番号も進まない", () => {
    const scopeA = beatInputScope();
    const beforeS = beatInputState(scopeA, "s").revision;
    const dt = draftAt("t");
    const ft = mount("t", dt).field;
    dirty(dt, ft, 1);
    expect(beatInputState(scopeA, "s").revision).toBe(beforeS);
    expect(beatInputState(scopeA, "t").revision).toBeGreaterThan(0);
    setCurrentWorkspaceIdentity(WS_B);
    const scopeB = beatInputScope();
    const db = draftAt("b");
    const fb = mount("s", db).field;
    dirty(db, fb, 1);
    expect(beatInputState(scopeA, "s").revision).toBe(beforeS);
    expect(beatInputState(scopeB, "s").revision).toBeGreaterThan(0);
  });

  it("解消の直後の再入力で active に戻り、番号は前より大きい。全部消えた後も巻き戻らない", () => {
    const scope = beatInputScope();
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const first = beatInputState(scope, "s").revision;
    cancelDraft(draft, field);
    const cleared = beatInputState(scope, "s");
    expect(cleared.active).toBe(false);
    expect(cleared.revision).toBeGreaterThan(first);
    dirty(draft, field, 2);
    const again = beatInputState(scope, "s");
    expect(again.active).toBe(true);
    expect(again.revision).toBeGreaterThan(cleared.revision);
  });
});

describe("isGridBeatPending との一致", () => {
  it("印の追加・解除、末尾、失敗、2 欄、変換の各段階で一致する", async () => {
    const same = (expected: boolean) => {
      expect(activeOf("s")).toBe(expected);
      expect(isGridBeatPending("s")).toBe(expected);
    };
    const d1 = draftAt("d1");
    const f1 = mount("s", d1).field;
    same(false);
    dirty(d1, f1, 1);
    same(true);
    f1.composition.onCompositionStart();
    same(true);
    f1.composition.onCompositionEnd();
    same(true);
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    same(true);
    settle(d1, f1);
    same(true);
    g.open();
    await run;
    await drain();
    same(false);
    dirty(d1, f1, 2);
    await expect(runGridBeatMutation("s", failing)).rejects.toThrow(
      "write failed",
    );
    await drain();
    same(true);
    const d2 = draftAt("d2");
    const f2 = mount("s", d2).field;
    dirty(d2, f2, 1);
    same(true);
    cancelDraft(d1, f1);
    same(true);
    cancelDraft(d2, f2);
    same(false);
  });
});

describe("稿の無い欄の変換", () => {
  it("開始で一致して true になり、終了で false に戻る", () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    expect(isGridBeatPending("s")).toBe(false);
    field.composition.onCompositionStart();
    expect(activeOf("s")).toBe(true);
    expect(isGridBeatPending("s")).toBe(true);
    field.composition.onCompositionEnd();
    expect(activeOf("s")).toBe(false);
    expect(isGridBeatPending("s")).toBe(false);
  });
});

describe("空振りは番号も通知も変えない", () => {
  it("稿の無い欄の update・settled・cancel は番号を変えず、通知もしない", async () => {
    const scope = beatInputScope();
    const wake = vi.fn();
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    const unsubscribe = subscribeBeatInput(scope, "s", wake);
    const before = beatInputState(scope, "s").revision;
    field.update();
    field.settled();
    cancelDraft(draft, field);
    await drain();
    expect(beatInputState(scope, "s").revision).toBe(before);
    expect(wake).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("既に印がある欄の変換の開始・終了は番号も通知も変えない", async () => {
    const scope = beatInputScope();
    const wake = vi.fn();
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const unsubscribe = subscribeBeatInput(scope, "s", wake);
    await drain();
    const before = beatInputState(scope, "s").revision;
    field.composition.onCompositionStart();
    field.composition.onCompositionEnd();
    await drain();
    expect(beatInputState(scope, "s")).toEqual({
      active: true,
      revision: before,
    });
    expect(wake).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("印の無い欄の変換の終了と、編集の終わりは番号も通知も変えない", async () => {
    const scope = beatInputScope();
    const wake = vi.fn();
    const draft = draftAt("d1");
    const { field, setEditing } = mount("s", draft, true);
    const unsubscribe = subscribeBeatInput(scope, "s", wake);
    const before = beatInputState(scope, "s").revision;
    field.composition.onCompositionEnd();
    setEditing(false);
    await drain();
    expect(beatInputState(scope, "s")).toEqual({
      active: false,
      revision: before,
    });
    expect(wake).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("reset の後に古い末尾が完了しても、次の active と番号に響かない", async () => {
    const g = gate();
    const old = runGridBeatMutation("s", () => g.opened);
    expect(stateOf("s").revision).toBeGreaterThan(0);
    _resetGridBeatMutationQueueForTests();
    expect(stateOf("s")).toEqual({ active: false, revision: 0 });
    g.open();
    await old;
    await drain();
    expect(stateOf("s")).toEqual({ active: false, revision: 0 });
    const next = runGridBeatMutation("s", async () => {});
    expect(stateOf("s")).toEqual({ active: true, revision: 1 });
    await next;
    await drain();
    expect(stateOf("s")).toEqual({ active: false, revision: 2 });
  });
});

describe("wake（購読）", () => {
  it("同じ同期区間の複数の変化は、microtask に 1 回にまとめて通知する", async () => {
    const wake = vi.fn();
    const unsubscribe = subscribeBeatInput(beatInputScope(), "s", wake);
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    cancelDraft(draft, field);
    expect(wake).not.toHaveBeenCalled();
    await drain();
    expect(wake).toHaveBeenCalledTimes(1);
    g.open();
    await run;
    await drain();
    expect(wake).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("既存の購読者が残っていても、登録より前の変化は後から登録した購読者を呼ばない", async () => {
    const scope = beatInputScope();
    const first = vi.fn();
    const second = vi.fn();
    const u1 = subscribeBeatInput(scope, "s", first);
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const u2 = subscribeBeatInput(scope, "s", second);
    await drain();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    settle(draft, field);
    await drain();
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(1);
    u1();
    u2();
  });

  it("通知の途中で後の購読を解除すると、その回は呼ばれない", async () => {
    const scope = beatInputScope();
    let unsubscribeSecond = (): void => {};
    const first = vi.fn(() => unsubscribeSecond());
    const second = vi.fn();
    const u1 = subscribeBeatInput(scope, "s", first);
    unsubscribeSecond = subscribeBeatInput(scope, "s", second);
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    await drain();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    u1();
  });

  it("解除の後は呼ばず、解除の二重呼びは無害", async () => {
    const wake = vi.fn();
    const unsubscribe = subscribeBeatInput(beatInputScope(), "s", wake);
    unsubscribe();
    unsubscribe();
    await runGridBeatMutation("s", async () => {});
    await drain();
    expect(wake).not.toHaveBeenCalled();
  });

  it("予約された通知の後で解除しても呼ばれない", async () => {
    const wake = vi.fn();
    const unsubscribe = subscribeBeatInput(beatInputScope(), "s", wake);
    const g = gate();
    const run = runGridBeatMutation("s", () => g.opened);
    unsubscribe();
    await drain();
    expect(wake).not.toHaveBeenCalled();
    g.open();
    await run;
    await drain();
  });

  it("別の場面・別の作業場の変化では呼ばず、対象の変化では呼ぶ", async () => {
    const wake = vi.fn();
    const unsubscribe = subscribeBeatInput(beatInputScope(), "s", wake);
    const dt = draftAt("t");
    const ft = mount("t", dt).field;
    dirty(dt, ft, 1);
    setCurrentWorkspaceIdentity(WS_B);
    const db = draftAt("b");
    const fb = mount("s", db).field;
    dirty(db, fb, 1);
    await drain();
    expect(wake).not.toHaveBeenCalled();
    setCurrentWorkspaceIdentity(WS_A);
    const da = draftAt("a");
    const fa = mount("s", da).field;
    dirty(da, fa, 1);
    await drain();
    expect(wake).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("購読の登録より前に起きた変化は呼ばず、beatInputState で現状が分かる", async () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    const wake = vi.fn();
    const unsubscribe = subscribeBeatInput(beatInputScope(), "s", wake);
    await drain();
    expect(wake).not.toHaveBeenCalled();
    expect(activeOf("s")).toBe(true);
    unsubscribe();
  });

  it("通知の予約の後に別の購読者が登録しても、登録より前の変化では呼ばれない", async () => {
    const scope = beatInputScope();
    const first = vi.fn();
    const u1 = subscribeBeatInput(scope, "s", first);
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    u1();
    const second = vi.fn();
    const u2 = subscribeBeatInput(scope, "s", second);
    await drain();
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    settle(draft, field);
    await drain();
    expect(second).toHaveBeenCalledTimes(1);
    u2();
  });

  it("1 つの wake が throw しても、同じ場面の他の wake は呼ばれ、保存列も動く", async () => {
    const scope = beatInputScope();
    const boom = vi.fn(() => {
      throw new Error("wake failed");
    });
    const ok = vi.fn();
    const u1 = subscribeBeatInput(scope, "s", boom);
    const u2 = subscribeBeatInput(scope, "s", ok);
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    await drain();
    expect(boom).toHaveBeenCalledTimes(1);
    expect(ok).toHaveBeenCalledTimes(1);
    await runGridBeatMutation("s", async () => {});
    expect(activeOf("s")).toBe(true);
    u1();
    u2();
  });

  it("wake の中で起きた変化は、次の microtask で改めて通知される", async () => {
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    let calls = 0;
    const wake = vi.fn(() => {
      calls += 1;
      if (calls === 1) settle(draft, field);
    });
    const unsubscribe = subscribeBeatInput(beatInputScope(), "s", wake);
    dirty(draft, field, 1);
    await drain();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(activeOf("s")).toBe(false);
    unsubscribe();
  });

  it("reset の前の解除関数は、reset の後の新しい購読に響かない", async () => {
    const scope = beatInputScope();
    const oldWake = vi.fn();
    const oldUnsubscribe = subscribeBeatInput(scope, "s", oldWake);
    _resetGridBeatMutationQueueForTests();
    const newWake = vi.fn();
    const newUnsubscribe = subscribeBeatInput(scope, "s", newWake);
    oldUnsubscribe();
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    await drain();
    expect(oldWake).not.toHaveBeenCalled();
    expect(newWake).toHaveBeenCalledTimes(1);
    newUnsubscribe();
  });

  it("全部解除したら購読の表と予約の旗を保持しない", async () => {
    const scope = beatInputScope();
    const u1 = subscribeBeatInput(scope, "s", vi.fn());
    const u2 = subscribeBeatInput(scope, "s", vi.fn());
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    expect(_beatInputStateCountsForTests().watches).toBe(1);
    u1();
    u2();
    expect(_beatInputStateCountsForTests()).toMatchObject({
      watches: 0,
      subscribers: 0,
    });
    await drain();
    expect(_beatInputStateCountsForTests()).toMatchObject({
      watches: 0,
      subscribers: 0,
      scheduled: 0,
    });
  });

  it("reset の後は購読 0・番号が空で、予約済みの通知は何も呼ばない", async () => {
    const wake = vi.fn();
    subscribeBeatInput(beatInputScope(), "s", wake);
    const draft = draftAt("d1");
    const { field } = mount("s", draft);
    dirty(draft, field, 1);
    _resetGridBeatMutationQueueForTests();
    await drain();
    expect(wake).not.toHaveBeenCalled();
    expect(_beatInputStateCountsForTests()).toEqual({
      marks: 0,
      revisions: 0,
      watches: 0,
      subscribers: 0,
      scheduled: 0,
    });
  });
});

describe("gridBeatScope の文字列", () => {
  it("旧い式 JSON.stringify([作業場, 作品, 場面]) と同じ文字列で、beatInputKey とも一致する", () => {
    setCurrentWorkspaceIdentity(null);
    publishCurrentProjectId(null);
    expect(gridBeatScope("s")).toBe('[null,"default-project","s"]');
    expect(gridBeatScope("s")).toBe(beatInputKey(beatInputScope(), "s"));
    setCurrentWorkspaceIdentity({ path: "dummy-a", openRevision: 1 });
    publishCurrentProjectId("p1");
    expect(gridBeatScope("s")).toBe(
      '[{"path":"dummy-a","openRevision":1},"p1","s"]',
    );
    expect(gridBeatScope("s")).toBe(beatInputKey(beatInputScope(), "s"));
  });
});
