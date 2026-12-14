import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  registerRecoveryDraftProvider,
  unregisterRecoveryDraftProvider,
} from "@/features/editor/editorSaveRegistry";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { registerQuiescenceParticipant } from "@/application/lifecycle/quiescenceParticipants";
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
