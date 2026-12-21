import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  useProseStagingStore as store,
  type ProseStagingScope,
  type ReproposalReleaseReason,
} from "./proseStagingStore";
import { REPROPOSAL_PRIORITY_MS } from "./reproposalPriorityTiming";

const scope: ProseStagingScope = {
  sceneId: "scene",
  documentKey: encodeDocumentKey(documentKeyForEditor("scene", "scene")),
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
const acquire = () =>
  state().acquireReproposalPriority(scope, proposal.stagingId)!;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  const hold = state().reproposalHold;
  if (hold) state().releaseReproposalPriority(hold, "workspace-reset");
  store.setState(store.getInitialState());
  useInlineAiStore.getState().reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("再提示の優先", () => {
  it("10 秒で延長せずに解く", () => {
    const hold = acquire();
    expect(hold.expiresAt).toBe(Date.now() + 10_000);
    vi.advanceTimersByTime(9_999);
    expect(state().isReproposalPriorityHeld()).toBe(true);
    expect(acquire()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(state().isReproposalPriorityHeld()).toBe(false);
    expect(state().reproposalHold).toBeNull();
  });

  it("掃除の遅れは同期判定に影響せず、読みでは更新せず次の取得で交替する", () => {
    const old = acquire();
    vi.setSystemTime(old.expiresAt);
    expect(state().isReproposalPriorityHeld()).toBe(false);
    expect(state().reproposalHold).toBe(old);
    const next = acquire();
    expect(next.token).not.toBe(old.token);
    expect(state().releaseReproposalPriority(old, "shown")).toBe(false);
    expect(state().supersedeStagedProposal(old)).toBe(false);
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
      const hold = acquire();
      expect(state().releaseReproposalPriority(hold, reason)).toBe(true);
      expect(state().reproposalHold).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("同じ ID の元要求だけ失効し、引渡し後も表示成立まで保持する", () => {
    const hold = acquire();
    state().enqueue(proposal);
    expect(state().supersedeStagedProposal(hold)).toBe(true);
    expect(state().pending).toBeNull();
    const first = state().supersededRequest;
    expect(first).toEqual({ stagingId: "p", epoch: 1 });
    expect(state().reproposalHold).toBe(hold);
    expect(state().handOffReproposal(hold, proposal, scope, 0)).toEqual({
      ok: true,
    });
    expect(state().pending).toBe(proposal);
    expect(state().reproposalHold).toBe(hold);
    expect(state().releaseReproposalPriority(hold, "shown")).toBe(true);
    expect(state().reproposalHold).toBeNull();
    state().supersedeStagedProposal(acquire());
    expect(state().supersededRequest?.epoch).toBe(2);
    expect(first?.epoch).toBe(1);
  });

  it("別の pending は失効させない", () => {
    state().enqueue({ ...proposal, stagingId: "other" });
    const hold = acquire();
    const before = state();
    expect(state().supersedeStagedProposal(hold)).toBe(false);
    expect(state()).toBe(before);
  });

  it("別 ID への交替は superseded で旧保持だけ解く", () => {
    const hold = acquire();
    state().enqueue(proposal);
    const release = vi.spyOn(state(), "releaseReproposalPriority");
    const other = { ...proposal, stagingId: "other" };
    state().enqueue(other);
    expect(release).toHaveBeenCalledExactlyOnceWith(hold, "superseded");
    expect(state().pending).toBe(other);
    expect(state().supersededRequest).toBeNull();
    expect(state().reproposalHold).toBeNull();
  });

  it.each([
    [
      "stale-notice",
      "scope-changed",
      () => state().requestResurface(scope.sceneId),
    ],
    ["scope-mismatch", "scope-changed", () => {}],
    ["duplicate", "shown", () => state().enqueue(proposal)],
    ["duplicate", "shown", () => useInlineAiStore.setState({ stagingId: "p" })],
    [
      "expired",
      "expired",
      () => vi.setSystemTime(Date.now() + REPROPOSAL_PRIORITY_MS),
    ],
    [
      "no-hold",
      null,
      () =>
        state().releaseReproposalPriority(
          state().reproposalHold!,
          "left-scene",
        ),
    ],
  ] as const)("引渡し %s → %s", (reason, released, arrange) => {
    const hold = acquire();
    arrange();
    const current =
      reason === "scope-mismatch"
        ? { ...scope, projectionKey: "other" }
        : scope;
    const release = vi.spyOn(state(), "releaseReproposalPriority");
    expect(state().handOffReproposal(hold, proposal, current, 0)).toEqual({
      ok: false,
      reason,
    });
    if (released)
      expect(release).toHaveBeenCalledExactlyOnceWith(hold, released);
    else expect(release).not.toHaveBeenCalled();
    expect(state().reproposalHold).toBeNull();
  });

  it("作品を閉じると保持を解く", () => {
    setCurrentWorkspaceIdentity({ path: "test", openRevision: 1 });
    const hold = acquire();
    const release = vi.spyOn(state(), "releaseReproposalPriority");
    setCurrentWorkspaceIdentity(null);
    expect(release).toHaveBeenCalledExactlyOnceWith(hold, "workspace-reset");
    expect(state().reproposalHold).toBeNull();
  });
});
