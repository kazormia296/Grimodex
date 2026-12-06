// @vitest-environment happy-dom
import { StrictMode, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import { useEditorDocumentSession } from "@/features/editor/document/useEditorDocumentSession";
import { createPaneSessionBinding } from "./paneSessionBinding";
import { createSceneSession } from "./sceneSession";
import {
  acquireSceneSession,
  sceneSessionCountForTests,
} from "./sceneSessionRegistry";

const binding = (loadedVersion: number): LoadedEditorBinding => ({
  kind: "tree",
  id: "scene-1",
  nodeType: "scene",
  storage: "database",
  loadedVersion,
});

afterEach(() => {
  expect(sceneSessionCountForTests()).toBe(0);
});

describe("acquireSceneSession", () => {
  it("同じ鍵は同じ session、別の鍵は別の session。参照が 0 になったら捨てる", () => {
    const a1 = acquireSceneSession("a");
    const a2 = acquireSceneSession("a");
    const b = acquireSceneSession("b");
    expect(a2.session).toBe(a1.session);
    expect(b.session).not.toBe(a1.session);
    expect(sceneSessionCountForTests()).toBe(2);

    a1.release();
    expect(sceneSessionCountForTests()).toBe(2);
    // 2 回返しても、他の画面の参照を減らさない。
    a1.release();
    expect(sceneSessionCountForTests()).toBe(2);
    a2.release();
    expect(sceneSessionCountForTests()).toBe(1);
    b.release();
  });

  it("捨てた後に同じ鍵で借りると、新しい session になる", () => {
    const first = acquireSceneSession("a");
    first.session.setDirty(true);
    first.release();
    const second = acquireSceneSession("a");
    expect(second.session).not.toBe(first.session);
    expect(second.session.getState().isDirty).toBe(false);
    second.release();
  });
});

describe("createPaneSessionBinding", () => {
  it("付け替えても gate の object は同じで、版は今の session のものになる", () => {
    const pane = createPaneSessionBinding();
    const gate = pane.mutationGate;
    gate.commitLoad(binding(1));
    expect(gate.captureSave()?.binding).toEqual(binding(1));

    const other = createSceneSession();
    pane.bind(other);
    expect(pane.mutationGate).toBe(gate);
    expect(gate.captureSave()).toBeNull();

    pane.bindPrivate();
    expect(gate.captureSave()?.binding).toEqual(binding(1));
  });

  it("付け替える前に取った保存の対象は、付け替えた後は保存済みにしない", () => {
    const pane = createPaneSessionBinding();
    pane.mutationGate.commitLoad(binding(1));
    const snapshot = pane.mutationGate.captureSave()!;

    const other = createSceneSession();
    pane.bind(other);
    other.shared.binding = binding(1);
    other.shared.loadReady = true;
    expect(pane.mutationGate.commitSave(snapshot, binding(2))).toBe(false);
    expect(pane.mutationGate.mayClearDirty(snapshot)).toBe(false);
  });

  it("書き換え中の深さは画面ごとで、同じ session を見る別の画面の打鍵を隠さない", () => {
    const shared = createSceneSession();
    const left = createPaneSessionBinding();
    const right = createPaneSessionBinding();
    left.bind(shared);
    right.bind(shared);
    left.mutationGate.commitLoad(binding(1));

    left.mutationGate.runProgrammatic(() => {
      left.setDirtyRef.current(true);
      right.setDirtyRef.current(true);
    });
    // 左の自動の書込み中の印は数えず、右の打鍵は数える。
    expect(right.mutationGate.captureSave()?.editGeneration).toBe(1);
  });

  it("購読者がいる間だけ session を購読し、付け替えを知らせる", () => {
    const pane = createPaneSessionBinding();
    const seen: boolean[] = [];
    const stop = pane.subscribe(() => seen.push(pane.getState().isDirty));

    pane.setDirtyRef.current(true);
    const other = createSceneSession();
    pane.bind(other);
    other.setDirty(true);
    pane.bindPrivate();
    expect(seen).toEqual([true, false, true, true]);

    stop();
    other.setDirty(false);
    pane.setDirtyRef.current(false);
    expect(seen).toHaveLength(4);
  });
});

describe("useEditorDocumentSession（鍵）", () => {
  const strict = ({ children }: { children: ReactNode }) => (
    <StrictMode>{children}</StrictMode>
  );

  it("鍵なしは、画面ごとに別の session（今と同じ）", () => {
    const a = renderHook(() => useEditorDocumentSession());
    const b = renderHook(() => useEditorDocumentSession());
    act(() => a.result.current.setDirtyRef.current(true));
    expect(a.result.current.isDirty).toBe(true);
    expect(b.result.current.isDirty).toBe(false);
    expect(sceneSessionCountForTests()).toBe(0);
  });

  it("同じ鍵の画面は、未保存・保存中・Phase・版を共有する", () => {
    const left = renderHook(() => useEditorDocumentSession("doc:1"));
    const right = renderHook(() => useEditorDocumentSession("doc:1"));
    expect(sceneSessionCountForTests()).toBe(1);

    left.result.current.mutationGate.commitLoad(binding(3));
    expect(right.result.current.mutationGate.captureSave()?.binding).toEqual(
      binding(3),
    );

    act(() => {
      left.result.current.setDirtyRef.current(true);
      left.result.current.setSaving(true);
      left.result.current.setLoadedPhaseId("phase-1");
    });
    expect(right.result.current.isDirty).toBe(true);
    expect(right.result.current.isDirtyRef.current).toBe(true);
    expect(right.result.current.isSaving).toBe(true);
    expect(right.result.current.loadedPhaseId).toBe("phase-1");

    left.unmount();
    expect(sceneSessionCountForTests()).toBe(1);
    // 片方が外れても、残った画面は session を持ち続ける。
    expect(right.result.current.isDirty).toBe(true);
    right.unmount();
    expect(sceneSessionCountForTests()).toBe(0);
  });

  it("別の鍵の画面とは何も共有しない", () => {
    const a = renderHook(() => useEditorDocumentSession("doc:1"));
    const b = renderHook(() => useEditorDocumentSession("doc:2"));
    act(() => a.result.current.setDirtyRef.current(true));
    expect(b.result.current.isDirty).toBe(false);
    a.unmount();
    b.unmount();
  });

  it("鍵が変わると、古い session を外して新しい session を見る。gate と setter の参照は同じ", () => {
    const { result, rerender, unmount } = renderHook(
      ({ id }: { id: string | null }) => useEditorDocumentSession(id),
      { initialProps: { id: "doc:1" as string | null } },
    );
    const first = result.current;
    act(() => first.setDirtyRef.current(true));
    expect(result.current.isDirty).toBe(true);

    rerender({ id: "doc:2" });
    expect(result.current.isDirty).toBe(false);
    expect(result.current.mutationGate).toBe(first.mutationGate);
    expect(result.current.setDirtyRef).toBe(first.setDirtyRef);
    expect(result.current.isDirtyRef).toBe(first.isDirtyRef);
    expect(sceneSessionCountForTests()).toBe(1);

    rerender({ id: null });
    expect(sceneSessionCountForTests()).toBe(0);
    unmount();
  });

  it("StrictMode の二重の effect でも、参照は数え違えない", () => {
    const { unmount } = renderHook(() => useEditorDocumentSession("doc:1"), {
      wrapper: strict,
    });
    expect(sceneSessionCountForTests()).toBe(1);
    unmount();
    expect(sceneSessionCountForTests()).toBe(0);
  });
});
