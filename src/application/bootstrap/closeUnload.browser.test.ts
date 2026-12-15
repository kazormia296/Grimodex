import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  cancelPendingSynopsisSave,
  schedulePendingSynopsisSave,
} from "@/features/editor/pendingSynopsisSaves";
import { collectQuiescenceProviderRecovery } from "@/lib/quiescenceProviders";
import {
  registerRecoveryDraftProvider,
  unregisterRecoveryDraftProvider,
} from "@/features/editor/editorSaveRegistry";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { renderHook } from "@testing-library/react";
import { createLatestValueDraftController } from "@/application/lifecycle/latestValueDraftController";
import { useQuiescentDraftParticipant } from "@/application/lifecycle/useQuiescentDraftParticipant";
import {
  collectQuiescenceParticipantRecovery,
  registerQuiescenceParticipant,
} from "@/application/lifecycle/quiescenceParticipants";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import {
  hasUnresolvedEditorChanges,
  setUnresolvedEditorChanges,
} from "@/lib/editorQuiescence";
import { closeWindow, onWindowCloseRequested } from "@/lib/windowControls";
import type { CloseRequest } from "@/types/grimodex-bridge.d.ts";
import {
  captureCloseDrafts,
  installCloseUnload,
  shouldVetoBeforeUnload,
} from "./closeUnload";

afterEach(() => {
  setUnresolvedEditorChanges(false);
  vi.unstubAllGlobals();
});

describe("Electron の未保存のままの離脱", () => {
  it("同じ本文・同じ番号でも担当の再登録や参加者の dirty 交替を検出する", () => {
    let dirty = false;
    const unregister = registerQuiescenceParticipant({
      id: "draft",
      flush: async () => {},
      isDirty: () => dirty,
    });
    const provider = () => ({ plainText: "same", prosemirror: {} });
    const editor = createEditorInstanceId();
    registerRecoveryDraftProvider("scene", editor, provider);
    try {
      const same = captureCloseDrafts(true);
      dirty = true;
      expect(same()).toBe(false);
      const after = captureCloseDrafts(true);
      unregisterRecoveryDraftProvider("scene", editor, provider);
      registerRecoveryDraftProvider("scene", editor, provider);
      expect(after()).toBe(false);
    } finally {
      unregister();
      unregisterRecoveryDraftProvider("scene", editor, provider);
    }
  });

  function failedSaveClose() {
    const close = vi.fn(async () => {});
    const onFailure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: flushStrictQuiescence,
      close,
      capture: captureCloseDrafts,
      onFailure,
    });
    const deliver = (request: CloseRequest) => {
      const preventDefault = vi.fn();
      controller.handleCloseRequest({ request, preventDefault });
      return preventDefault;
    };
    const selectDiscard = async () => {
      deliver({ requestId: 1, phase: "request" });
      deliver({ requestId: 1, phase: "continue" });
      await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
      controller.discardAndClose();
      await vi.waitFor(() =>
        expect(close).toHaveBeenCalledWith({
          requestId: 1,
          phase: "continue",
          discard: true,
        }),
      );
    };
    return { deliver, selectDiscard };
  }

  it("同一登録で A→B→A と変わった稿への古い破棄を最終回答で拒否する", async () => {
    const draft = createLatestValueDraftController("grid", "", async () => {
      throw Error();
    });
    draft.markDirty("A");
    const { unmount } = renderHook(() =>
      useQuiescentDraftParticipant({
        id: draft.identity,
        enabled: true,
        isDirty: () => draft.dirty,
        generation: () => draft.generation,
        recovery: () => ({ text: draft.latestValue }),
        flush: draft.save,
        discard: vi.fn(),
      }),
    );
    const { deliver, selectDiscard } = failedSaveClose();
    try {
      await selectDiscard();
      draft.markDirty("B");
      draft.markDirty("A");
      expect(collectQuiescenceParticipantRecovery()).toEqual([{ text: "A" }]);
      expect(
        deliver({ requestId: 1, phase: "final", discard: true }),
      ).toHaveBeenCalledOnce();
      expect(draft.dirty).toBe(true);
    } finally {
      deliver({ requestId: 1, phase: "cancel" });
      draft.reset("");
      unmount();
    }
  });

  it.each([false, true])(
    "あらすじ A の失敗後の破棄は同じ鍵・回復値でも新しい要求を拒否する（B→A: %s）",
    async (replace) => {
      const key = "grid-synopsis";
      const owner = Symbol();
      const persist = vi.fn(async () => {
        throw Error("save failed");
      });
      const schedule = (value: string) =>
        schedulePendingSynopsisSave({ key, owner, value, persist });
      const { deliver, selectDiscard } = failedSaveClose();
      try {
        schedule("A");
        await selectDiscard();
        expect(persist).toHaveBeenCalledExactlyOnceWith("A");
        if (replace) {
          schedule("B");
          schedule("A");
        }
        expect(collectQuiescenceProviderRecovery()).toContainEqual({
          kind: "inline-synopsis",
          documentKey: key,
          value: "A",
        });
        expect(
          deliver({ requestId: 1, phase: "final", discard: true }),
        ).toHaveBeenCalledTimes(replace ? 1 : 0);
        expect(persist).toHaveBeenCalledOnce();
      } finally {
        deliver({ requestId: 1, phase: "cancel" });
        cancelPendingSynopsisSave(key, owner);
      }
    },
  );

  it("本文も回復値の形式を変えずに編集世代を比べる", () => {
    const editor = createEditorInstanceId();
    const provider = () => ({ plainText: "same", prosemirror: {} });
    let generation = 1;
    registerRecoveryDraftProvider("scene", editor, provider, () => generation);
    try {
      const same = captureCloseDrafts(true);
      expect(same()).toBe(true);
      generation += 2;
      expect(same()).toBe(false);
    } finally {
      unregisterRecoveryDraftProvider("scene", editor, provider);
    }
  });

  it.each(["本文", "Matrix", "Grid 競合"])(
    "%s: 破棄の選択から最終返答後も拒否、取消で同じ稿を編集できる",
    async (id) => {
      const close = vi.fn(async () => {});
      let receive!: (m: CloseRequest) => boolean;
      vi.stubGlobal("grimodex", {
        shell: "electron",
        windowControls: {
          close,
          onCloseRequested(cb: typeof receive) {
            receive = cb;
            return () => {};
          },
        },
      });
      const draft = document.createElement("textarea");
      draft.value = "draft";
      const discard = vi.fn(() => {
        draft.value = "";
      });
      const unregister = registerQuiescenceParticipant({
        id,
        isDirty: () => !!draft.value,
        discard,
        recovery: () => ({ id, value: draft.value }),
        flush: async () => {
          throw Error("save refused");
        },
      });
      // Matrix・競合稿の製品入口が開くまでは、同じ未保存投影に試験内から参加する。
      setUnresolvedEditorChanges(true);
      const onFailure = vi.fn();
      const controller = createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        flush: flushStrictQuiescence,
        close: closeWindow,
        capture: captureCloseDrafts,
        onFailure,
        discard,
      });
      const unlisten = await onWindowCloseRequested(
        controller.handleCloseRequest,
      );
      const stop = installCloseUnload(controller);
      const reload = () =>
        window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
      try {
        expect(reload()).toBe(false);
        expect(receive({ phase: "request", requestId: 5 })).toBe(false);
        expect(canScheduleQuiescenceMutation()).toBe(true);
        receive({ phase: "continue", requestId: 5 });
        await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
        controller.discardAndClose();
        expect(shouldVetoBeforeUnload(true, controller)).toBe(true);
        await vi.waitFor(() =>
          expect(close).toHaveBeenCalledWith({
            phase: "continue",
            requestId: 5,
            discard: true,
          }),
        );
        expect(receive({ phase: "final", requestId: 5, discard: true })).toBe(
          false,
        );
        expect(shouldVetoBeforeUnload(true, controller)).toBe(true);
        expect(reload()).toBe(false);
        window.dispatchEvent(new PageTransitionEvent("pagehide"));
        expect(canScheduleQuiescenceMutation()).toBe(false);
        receive({ phase: "cancel", requestId: 5 });
        expect(discard).not.toHaveBeenCalled();
        expect(hasUnresolvedEditorChanges()).toBe(true);
        expect(canScheduleQuiescenceMutation()).toBe(true);
        draft.setRangeText("!", 5, 5);
        expect(draft.value).toBe("draft!");
        expect(reload()).toBe(false);
        setUnresolvedEditorChanges(false);
        expect(reload()).toBe(true);
      } finally {
        stop();
        receive({ phase: "cancel", requestId: 5 });
        unlisten();
        unregister();
      }
    },
  );
});
