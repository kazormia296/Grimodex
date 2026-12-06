// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createEditorMutationGate } from "@/features/editor/document/mutationGate";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import { useEditorDocumentSession } from "@/features/editor/document/useEditorDocumentSession";
import { createSceneSession } from "./sceneSession";

const binding = (loadedVersion: number): LoadedEditorBinding => ({
  kind: "tree",
  id: "scene-1",
  nodeType: "scene",
  storage: "database",
  loadedVersion,
});

describe("createSceneSession", () => {
  it("同じ session の gate は版と編集世代を共有し、書き換え中の深さは画面ごと", () => {
    const session = createSceneSession();
    const left = createEditorMutationGate(session.shared);
    const right = createEditorMutationGate(session.shared);

    left.commitLoad(binding(1));
    expect(right.captureSave()).toEqual({
      binding: binding(1),
      editGeneration: 0,
    });

    // 左の自動の書込み中でも、右の打鍵は編集として数える。
    left.runProgrammatic(() => {
      left.markEdited();
      expect(right.isProgrammatic()).toBe(false);
      right.markEdited();
    });
    expect(left.captureSave()?.editGeneration).toBe(1);
    expect(right.captureSave()?.editGeneration).toBe(1);

    // 右が保存した版を、左も同じ版として見る。
    const snapshot = left.captureSave()!;
    expect(right.commitSave(snapshot, binding(2))).toBe(true);
    expect(left.captureSave()?.binding).toEqual(binding(2));
  });

  it("別の session とは何も共有しない", () => {
    const one = createEditorMutationGate(createSceneSession().shared);
    const other = createEditorMutationGate(createSceneSession().shared);
    one.commitLoad(binding(1));
    one.markEdited();
    expect(other.captureSave()).toBeNull();
  });

  it("値が変わった時だけ購読者へ知らせ、解除後は知らせない", () => {
    const session = createSceneSession();
    const listener = vi.fn();
    const unsubscribe = session.subscribe(listener);

    session.setDirty(false);
    session.setSaving(false);
    session.setLoadedPhaseId(null);
    expect(listener).not.toHaveBeenCalled();

    const before = session.getState();
    session.setDirty(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(session.getState()).not.toBe(before);
    expect(session.getState()).toEqual({
      isDirty: true,
      isSaving: false,
      loadedPhaseId: null,
    });
    // 同じ値を重ねても、状態の identity は変えない。
    const same = session.getState();
    session.setDirty(true);
    expect(session.getState()).toBe(same);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    session.setSaving(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("isDirtyRef は書込みと同じ tick で値を返す", () => {
    const session = createSceneSession();
    expect(session.isDirtyRef.current).toBe(false);
    session.setDirty(true);
    expect(session.isDirtyRef.current).toBe(true);
    session.setDirty(false);
    expect(session.isDirtyRef.current).toBe(false);
  });
});

describe("useEditorDocumentSession（委譲の形）", () => {
  it("未保存・保存中・Phase を描画に返し、isDirtyRef は同じ tick で更新される", () => {
    const { result } = renderHook(() => useEditorDocumentSession());
    expect(result.current.isDirty).toBe(false);

    act(() => {
      result.current.setDirtyRef.current(true);
      expect(result.current.isDirtyRef.current).toBe(true);
    });
    expect(result.current.isDirty).toBe(true);

    act(() => {
      result.current.setSaving(true);
      result.current.setLoadedPhaseId("phase-1");
    });
    expect(result.current.isSaving).toBe(true);
    expect(result.current.loadedPhaseId).toBe("phase-1");

    act(() => result.current.setDirtyRef.current(false));
    expect(result.current.isDirty).toBe(false);
    expect(result.current.isDirtyRef.current).toBe(false);
  });

  it("gate と setter は再描画しても同じ参照のまま", () => {
    const { result, rerender } = renderHook(() => useEditorDocumentSession());
    const first = result.current;
    rerender();
    expect(result.current.mutationGate).toBe(first.mutationGate);
    expect(result.current.setDirtyRef).toBe(first.setDirtyRef);
    expect(result.current.isDirtyRef).toBe(first.isDirtyRef);
    expect(result.current.setSaving).toBe(first.setSaving);
    expect(result.current.setLoadedPhaseId).toBe(first.setLoadedPhaseId);
  });

  it("未保存にすると、読込み後なら編集世代が進み、読込み前や自動の書込み中は進まない", () => {
    const { result } = renderHook(() => useEditorDocumentSession());
    const { mutationGate, setDirtyRef } = result.current;

    act(() => setDirtyRef.current(true));
    expect(mutationGate.captureSave()).toBeNull();

    mutationGate.commitLoad(binding(1));
    act(() => setDirtyRef.current(true));
    expect(mutationGate.captureSave()?.editGeneration).toBe(1);

    mutationGate.runProgrammatic(() => {
      act(() => setDirtyRef.current(true));
    });
    expect(mutationGate.captureSave()?.editGeneration).toBe(1);

    // 未保存を外す時は世代を進めない。
    act(() => setDirtyRef.current(false));
    expect(mutationGate.captureSave()?.editGeneration).toBe(1);
  });

  it("2 つのコンポーネントは別の session を持つ（今は画面ごと）", () => {
    const a = renderHook(() => useEditorDocumentSession());
    const b = renderHook(() => useEditorDocumentSession());
    act(() => a.result.current.setDirtyRef.current(true));
    expect(a.result.current.isDirty).toBe(true);
    expect(b.result.current.isDirty).toBe(false);
  });
});
