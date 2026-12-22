import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import { runCoordinatedDocumentSave } from "@/features/editor/document/documentSaveCoordinator";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { createProseAdmission, type ProseOwner } from "./proseAdmission";
import {
  acquireReproposalPriority,
  isReproposalPriorityHeld,
  type ProseStagingScope,
  type ReproposalReleaseReason,
} from "./reproposalPriority";
import { useProseStagingStore as store } from "./proseStagingStore";
import { REPROPOSAL_PRIORITY_MS } from "./reproposalPriorityTiming";

const key = documentKeyForEditor("scene", "scene");
const scope: ProseStagingScope = {
  sceneId: key.id,
  documentKey: encodeDocumentKey(key),
  projectionKey: "projection",
  groupIndex: 0,
};
const proposal = {
  sceneId: scope.sceneId,
  stagingId: "p",
  text: "案",
  mode: "insert",
} as const;
const state = store.getState;
const acquire = () => acquireReproposalPriority(scope, proposal.stagingId)!;

function bind() {
  const hold = acquire();
  const pane = {
    sceneId: scope.sceneId,
    groupIndex: 0 as const,
    isRecipient: true,
    projection: {
      keyRef: { current: scope.projectionKey! },
      readyRef: { current: true },
      documentKeyRef: { current: key },
    },
  };
  hold.bind(pane);
  return { hold, pane };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  const hold = state().reproposalHold;
  hold?.release("workspace-reset");
  store.setState(store.getInitialState(), true);
  useInlineAiStore.getState().reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("再提示の優先", () => {
  it("10 秒で延長せずに解く", () => {
    const hold = acquire();
    expect(hold.expiresAt).toBe(Date.now() + 10_000);
    vi.advanceTimersByTime(9_999);
    expect(isReproposalPriorityHeld()).toBe(true);
    expect(acquire()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(isReproposalPriorityHeld()).toBe(false);
    expect(state().reproposalHold).toBeNull();
  });

  it("掃除の遅れは同期判定に影響せず、読みでは更新せず次の取得で交替する", () => {
    const old = acquire();
    vi.setSystemTime(old.expiresAt);
    expect(isReproposalPriorityHeld()).toBe(false);
    expect(state().reproposalHold).toBe(old);
    const next = acquire();
    expect(next.token).not.toBe(old.token);
    old.release("shown");
    expect(old.supersede()).toBe(false);
    expect(state().reproposalHold).toBe(next);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each([
    "shown",
    "no-target",
    "suppressed",
    "save-failed",
    "load-failed",
    "show-failed",
    "expired",
    "left-scene",
    "scope-changed",
    "lease-released",
    "superseded",
    "normal-save",
    "workspace-reset",
  ] satisfies ReproposalReleaseReason[])(
    "解除理由 %s で保持とタイマーを外す",
    (reason) => {
      const { hold } = bind();
      expect(hold.handOff(proposal, scope, 0)).toEqual({ ok: true });
      const pending = state().pending;
      hold.release(reason);
      const discard = [
        "left-scene",
        "scope-changed",
        "workspace-reset",
      ].includes(reason);
      expect(state().pending).toBe(discard ? null : pending);
      expect(state().reproposalHold).toBeNull();
      expect(state().lastReleaseReason).toBe(reason);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("同じ ID の元要求だけ失効し、引渡し後も表示成立まで保持する", () => {
    const { hold } = bind();
    state().enqueue(proposal);
    expect(hold.supersede()).toBe(true);
    expect(state().pending).toBeNull();
    expect(state().reproposalHold).toBe(hold);
    expect(hold.handOff(proposal, scope, 0)).toEqual({
      ok: true,
    });
    const delivered = state().pending;
    expect(delivered).toMatchObject({ ...proposal, receipt: { scope } });
    expect(hold.supersede()).toBe(true);
    expect(state().pending).toBe(delivered);
    expect(state().reproposalHold).toBe(hold);
    hold.release("shown");
    expect(state().reproposalHold).toBeNull();
    expect(state().pending).toBe(delivered);
  });

  it("別の pending は失効させない", () => {
    state().enqueue({ ...proposal, stagingId: "other" });
    const hold = acquire();
    const before = state();
    expect(hold.supersede()).toBe(false);
    expect(state()).toBe(before);
  });

  it("別 ID への交替は superseded で旧保持だけ解く", () => {
    const hold = acquire();
    state().enqueue(proposal);
    const release = vi.spyOn(hold, "release");
    const other = { ...proposal, stagingId: "other" };
    state().enqueue(other);
    expect(release).toHaveBeenCalledExactlyOnceWith("superseded");
    expect(state().pending).toBe(other);
    expect(state().reproposalHold).toBeNull();
  });

  it("後続の保存を待たずに元の保存の決着で遅着の抑止を終える", async () => {
    const first = runCoordinatedDocumentSave(key, async () => {});
    const { hold, pane } = bind();
    hold.release("superseded");
    const next = runCoordinatedDocumentSave(key, async () =>
      state().receiver!.notice(pane, 1),
    );
    await first;
    await expect(next).resolves.toBeUndefined();
  });

  it.each(["保存の拒否", "期限", "タイマーの遅れ"])(
    "別 ID への交替後の%sで遅着の抑止を終える",
    async (exit) => {
      let fail!: (error: Error) => void;
      const wait = new Promise<void>((_, reject) => {
        fail = reject;
      });
      const saving = runCoordinatedDocumentSave(key, () => wait);
      const { hold, pane } = bind();
      hold.release("superseded");
      await vi.advanceTimersByTimeAsync(0);
      const reject = async () => {
        fail(new Error("save failed"));
        await expect(saving).rejects.toThrow("save failed");
      };
      try {
        if (exit === "保存の拒否") await reject();
        else if (exit === "期限")
          await vi.advanceTimersByTimeAsync(REPROPOSAL_PRIORITY_MS);
        else vi.setSystemTime(Date.now() + REPROPOSAL_PRIORITY_MS);
        expect(state().receiver!.notice(pane, 1)).toBeUndefined();
      } finally {
        if (exit !== "保存の拒否") await reject();
      }
    },
  );

  it.each([
    ["stale-notice", null, () => state().requestResurface(scope.sceneId)],
    ["scope-mismatch", "scope-changed", () => {}],
    ["duplicate", null, () => state().enqueue(proposal)],
    [
      "duplicate",
      "shown",
      () => useInlineAiStore.setState({ status: "diffShown", stagingId: "p" }),
    ],
    [
      "expired",
      "expired",
      () => vi.setSystemTime(Date.now() + REPROPOSAL_PRIORITY_MS),
    ],
    ["no-hold", null, () => state().reproposalHold!.release("left-scene")],
  ] as const)("引渡し %s → %s", (reason, released, arrange) => {
    const { hold } = bind();
    arrange();
    const current =
      reason === "scope-mismatch"
        ? { ...scope, projectionKey: "other" }
        : scope;
    const release = vi.spyOn(hold, "release");
    expect(hold.handOff(proposal, current, 0)).toEqual({
      ok: false,
      reason,
    });
    if (released) expect(release).toHaveBeenCalledExactlyOnceWith(released);
    else expect(release).not.toHaveBeenCalled();
    expect(state().reproposalHold).toBe(
      released || reason === "no-hold" ? null : hold,
    );
  });

  it("取得時の通知世代で引き渡す", () => {
    state().requestResurface("other");
    const { resurfaceNonce } = state();
    const { hold } = bind();
    expect(hold.handOff(proposal, scope, resurfaceNonce)).toEqual({ ok: true });
  });

  it("別場面の通知後も引渡しを受け付け、保持を続ける", () => {
    const { hold } = bind();
    state().requestResurface("other");
    expect(hold.handOff(proposal, scope, 0)).toEqual({ ok: true });
    expect(state().reproposalHold).toBe(hold);
  });

  it("同じ場面と別場面の通知が続くと、同じ場面の最新世代で引き渡す", () => {
    const { hold } = bind();
    state().requestResurface(scope.sceneId);
    state().requestResurface("other");
    const release = vi.spyOn(hold, "release");
    expect(hold.handOff(proposal, scope, 0)).toEqual({
      ok: false,
      reason: "stale-notice",
    });
    expect(release).not.toHaveBeenCalled();
    expect(hold.handOff(proposal, scope, 1)).toEqual({ ok: true });
  });

  it("結び付いた通知が抑止されたときは優先だけを解いて通常の引渡しに戻す", () => {
    const { hold, pane } = bind();
    const notice = hold.notice(pane, 0);
    expect(notice).toBeTruthy();
    expect(notice && notice.deliver(proposal, true)).toBe(false);
    expect(state().lastReleaseReason).toBe("suppressed");
    expect(state().reproposalHold).toBeNull();
  });

  it("受取ペインがなければ通知時に保持を解いて通常の再読に戻す", () => {
    const hold = acquire();
    const pane = { sceneId: scope.sceneId, isRecipient: false };
    expect(hold.notice(pane, 0)).toBeUndefined();
    expect(state().lastReleaseReason).toBe("no-target");
    expect(state().reproposalHold).toBeNull();
  });

  it.each([
    [true, "suppressed"],
    [false, "no-target"],
  ] as const)("表示を見送ると優先だけを解く（editor=%s）", (editor, reason) => {
    const { hold } = bind();
    expect(hold.handOff(proposal, scope, 0)).toEqual({ ok: true });
    const pending = state().pending;
    hold.skipDisplay(editor);
    expect(state().lastReleaseReason).toBe(reason);
    expect(state().reproposalHold).toBeNull();
    expect(state().pending).toBe(pending);
  });

  it("同じ作業場でも作品の変更で解く", () => {
    publishCurrentProjectId("before");
    acquire();
    publishCurrentProjectId("after");
    expect(state().lastReleaseReason).toBe("workspace-reset");
    expect(state().reproposalHold).toBeNull();
    publishCurrentProjectId(null);
  });

  it("作品を閉じると保持を解く", () => {
    setCurrentWorkspaceIdentity({ path: "test", openRevision: 1 });
    const hold = acquire();
    const release = vi.spyOn(hold, "release");
    setCurrentWorkspaceIdentity(null);
    expect(release).toHaveBeenCalledExactlyOnceWith("workspace-reset");
    expect(state().reproposalHold).toBeNull();
  });
});

it("maintains one pending proposal and an independent resurface request", () => {
  const initial = state();
  const first = {
    stagingId: "1",
    sceneId: "a",
    text: "",
    mode: "append",
  } as const;
  const second = { ...first, stagingId: "2", sceneId: "b" };
  expect(initial.pending).toBeNull();
  initial.enqueue(first);
  expect(state().pending).toBe(first);
  initial.enqueue(second);
  expect(state().pending).toBe(second);
  initial.requestResurface(first.sceneId);
  initial.clear();
  expect(state()).toMatchObject({
    pending: null,
    resurfaceNonce: initial.resurfaceNonce + 1,
    resurfaceSceneId: first.sceneId,
  });
});

it("keeps a released wait settled when its row appears in a scene response", () => {
  const owner = {
    path: "/workspace",
    openRevision: 1,
    projectId: "A",
    publication: 1,
  };
  const queue = createProseAdmission(() => owner);
  const scene = { kind: "scene", sceneId: "s" } as const;
  const first = { kind: "row", sceneId: "s", stagingId: "1" } as const;
  const second = { sceneId: "s", stagingId: "2" };
  const read = queue.beginRead(owner, scene)!;
  const [wait] = queue.completeRead(read, first, [first])!;
  expect(queue.release(wait)).toBe(true);
  expect(queue.completeRead(read, scene, [first, second])).toMatchObject([
    second,
  ]);
  expect(queue.select((row) => row.stagingId === "1")).toBeUndefined();
  expect(queue.unresolvedReads()).toBe(0);
});

it("keeps another scene eligible for overlap after a partial response during temporary unbind", () => {
  const owner = {
    path: "/workspace",
    openRevision: 1,
    projectId: "A",
    publication: 1,
  };
  let current: ProseOwner | null = owner;
  const queue = createProseAdmission(() => current);
  const a = { kind: "scene", sceneId: "a" } as const;
  const b = { kind: "scene", sceneId: "b" } as const;
  const rowA = { sceneId: "a", stagingId: "1" };
  const rowB = { sceneId: "b", stagingId: "1" };
  const read = queue.beginRead(owner, { kind: "project" })!;
  expect(queue.narrowRead(read, [a, b])).toBe(true);
  queue.setSceneInputActive(owner, "a", true);

  current = null;
  expect(queue.completeRead(read, a, [rowA])).toBeUndefined();
  expect(queue.unresolvedReads()).toBe(1);
  current = owner;
  expect(queue.select(() => true)).toBeUndefined();
  expect(queue.readMarks(owner, "a", "1").readUnknown).toBe(true);
  expect(queue.readMarks(owner, "b", "1").readUnknown).toBe(false);
  queue.setSceneInputActive(owner, "b", true);
  queue.setSceneInputActive(owner, "b", false);
  const later = queue.beginRead(owner, b)!;
  const [wait] = queue.completeRead(later, b, [rowB])!;
  expect(queue.readMarks(owner, "b", "1")).toEqual({
    inputOverlap: false,
    possibleReadOverlap: true,
    readUnknown: false,
  });
  expect(queue.completeRead(read, b, [rowB])).toEqual([wait]);
  expect(queue.unresolvedReads()).toBe(0);
});

it("marks pending rows in an unbound response and keeps the response range settled after rebinding", () => {
  const owner = {
    path: "/workspace",
    openRevision: 1,
    projectId: "A",
    publication: 1,
  };
  let current: ProseOwner | null = owner;
  const queue = createProseAdmission(() => current);
  const a = { kind: "scene", sceneId: "a" } as const;
  const first = { kind: "row", sceneId: "a", stagingId: "1" } as const;
  const second = { sceneId: "a", stagingId: "2" };
  const read = queue.beginRead(owner, a)!;
  const [wait] = queue.completeRead(read, first, [first])!;
  expect(queue.release(wait)).toBe(true);
  queue.setSceneInputActive(owner, "a", true);
  queue.setSceneInputActive(owner, "b", true);

  current = null;
  expect(queue.completeRead(read, a, [first, second])).toBeUndefined();
  current = owner;
  expect(queue.readMarks(owner, "a", "1").readUnknown).toBe(false);
  expect(queue.readMarks(owner, "a", "2").readUnknown).toBe(true);
  expect(queue.readMarks(owner, "b", "1").readUnknown).toBe(false);
  expect(queue.completeRead(read, a, [first, second])).toBeUndefined();
  expect(queue.select(() => true)).toBeUndefined();
});
