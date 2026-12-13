// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  subscribeGridBeatIdle,
  useGridBeatDraft,
} from "@/features/editor/beat/gridBeatMutationQueue";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

it("欄の解除は入力時の世代に届き、次の変換には切替先の購読だけが反応する", () => {
  const previous = getCurrentWorkspaceIdentity();
  const old = { path: "dummy", openRevision: 1 };
  const next = { ...old, openRevision: 2 };
  const draft = { identity: "grid", generation: 1, dirty: true };
  const first = vi.fn();
  const second = vi.fn();
  setCurrentWorkspaceIdentity(old);
  const view = renderHook(() => useGridBeatDraft("s", draft, true));
  const off = subscribeGridBeatIdle("s", first);
  view.result.current.update();
  setCurrentWorkspaceIdentity(next);
  const offNext = subscribeGridBeatIdle("s", second);
  try {
    draft.dirty = false;
    view.result.current.cancel();
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    view.result.current.composition.onCompositionStart();
    view.result.current.composition.onCompositionEnd();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  } finally {
    off();
    offNext();
    view.unmount();
    setCurrentWorkspaceIdentity(previous);
  }
});
