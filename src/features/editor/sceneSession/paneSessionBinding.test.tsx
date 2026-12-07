// @vitest-environment happy-dom
import { StrictMode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import { useEditorDocumentSession } from "@/features/editor/document/useEditorDocumentSession";
import { createPaneSessionBinding } from "./paneSessionBinding";
import * as sceneSession from "./sceneSession";

const binding = (loadedVersion: number): LoadedEditorBinding => ({
  kind: "tree",
  id: "scene-1",
  nodeType: "scene",
  storage: "database",
  loadedVersion,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createPaneSessionBinding", () => {
  it("同じ版を読み直しても、以前の保存で版や未保存を確定しない", () => {
    const { mutationGate: gate } = createPaneSessionBinding();
    gate.commitLoad(binding(1));
    const snapshot = gate.captureSave()!;

    gate.beginLoad();
    const reloaded = binding(1);
    gate.commitLoad(reloaded);
    expect(gate.commitSave(snapshot, binding(2))).toBe(false);
    expect(gate.mayClearDirty(snapshot)).toBe(false);
    expect(gate.captureSave()?.binding).toBe(reloaded);
  });

  it("書き換え中の深さは画面ごとで、別の画面の打鍵を数える", () => {
    const left = createPaneSessionBinding();
    const right = createPaneSessionBinding();
    left.mutationGate.commitLoad(binding(1));
    right.mutationGate.commitLoad(binding(2));

    left.mutationGate.runProgrammatic(() => {
      expect(left.mutationGate.isProgrammatic()).toBe(true);
      expect(right.mutationGate.isProgrammatic()).toBe(false);
      left.setDirtyRef.current(true);
      right.setDirtyRef.current(true);
    });
    expect(left.mutationGate.captureSave()?.editGeneration).toBe(0);
    expect(right.mutationGate.captureSave()?.editGeneration).toBe(1);
  });

  it("購読を解除するとその購読者への通知が止まる", () => {
    const pane = createPaneSessionBinding();
    const first = vi.fn(pane.getState);
    const second = vi.fn(pane.getState);
    const stopFirst = pane.subscribe(first);
    const stopSecond = pane.subscribe(second);

    pane.setDirtyRef.current(true);
    pane.setSaving(true);
    pane.setLoadedPhaseId("phase-1");
    expect(first.mock.results.map(({ value }) => value)).toEqual([
      { isDirty: true, isSaving: false, loadedPhaseId: null },
      { isDirty: true, isSaving: true, loadedPhaseId: null },
      { isDirty: true, isSaving: true, loadedPhaseId: "phase-1" },
    ]);

    stopFirst();
    pane.setDirtyRef.current(false);
    expect(first).toHaveBeenCalledTimes(3);
    expect(second).toHaveBeenCalledTimes(4);

    stopSecond();
    pane.setSaving(false);
    expect(first).toHaveBeenCalledTimes(3);
    expect(second).toHaveBeenCalledTimes(4);
  });
});

describe("useEditorDocumentSession", () => {
  it("未保存・保存中・Phase・版は画面ごとで、片方を閉じても残った画面は使える", () => {
    const left = renderHook(() => useEditorDocumentSession());
    const right = renderHook(() => useEditorDocumentSession());

    left.result.current.mutationGate.commitLoad(binding(3));
    expect(left.result.current.mutationGate.captureSave()?.binding).toEqual(
      binding(3),
    );
    expect(right.result.current.mutationGate.captureSave()).toBeNull();

    act(() => {
      left.result.current.setDirtyRef.current(true);
      left.result.current.setSaving(true);
      left.result.current.setLoadedPhaseId("phase-1");
    });
    expect(left.result.current).toMatchObject({
      isDirty: true,
      isSaving: true,
      loadedPhaseId: "phase-1",
    });
    expect(right.result.current).toMatchObject({
      isDirty: false,
      isSaving: false,
      loadedPhaseId: null,
    });
    expect(right.result.current.isDirtyRef.current).toBe(false);

    act(() => right.result.current.setDirtyRef.current(true));
    left.unmount();
    expect(right.result.current.isDirty).toBe(true);
    act(() => right.result.current.setDirtyRef.current(false));
    expect(right.result.current.isDirty).toBe(false);
  });

  it("StrictMode でも通知は一度だけ届き、unmount で購読を解除する", () => {
    const session = sceneSession.createSceneSession();
    const subscribe = session.subscribe;
    const notified = vi.fn();
    vi.spyOn(session, "subscribe").mockImplementation((listener) =>
      subscribe(() => {
        notified();
        listener();
      }),
    );
    vi.spyOn(sceneSession, "createSceneSession").mockReturnValue(session);

    const { result, unmount } = renderHook(() => useEditorDocumentSession(), {
      wrapper: StrictMode,
    });
    const { setSaving } = result.current;
    act(() => setSaving(true));
    expect(result.current.isSaving).toBe(true);
    expect(notified).toHaveBeenCalledTimes(1);

    unmount();
    setSaving(false);
    expect(session.getState().isSaving).toBe(false);
    expect(notified).toHaveBeenCalledTimes(1);
  });
});
