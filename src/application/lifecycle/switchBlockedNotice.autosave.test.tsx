// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  registerDiscardHandler,
  registerRecoveryDraftProvider,
  unregisterDiscardHandler,
  unregisterRecoveryDraftProvider,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useAutoSave } from "@/hooks/useAutoSave";
import { saveTextFile } from "@/lib/exportFile";
import {
  flushStrictQuiescence,
  StrictQuiescenceError,
} from "./quiescenceCoordinator";
import { notifySwitchFailure } from "./switchBlockedNotice";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }));
vi.mock("@/lib/exportFile", () => ({ saveTextFile: vi.fn() }));

const documentKey: DocumentKey = {
  kind: "tree",
  id: "scene-1",
  storage: "database",
};
const instanceId = createEditorInstanceId();
const oldText = "破棄する旧本文";
const newText = "再試行に失敗した後の新しい本文";

describe("切替の再試行に失敗した後の自動保存", () => {
  it.each([
    { cause: "保存失敗", conflict: false },
    { cause: "外部変更による一時停止", conflict: true },
  ])(
    "$cause で破棄した後も同じペインで新しい編集を保存できる",
    async ({ conflict }) => {
      vi.clearAllMocks();
      vi.mocked(saveTextFile).mockResolvedValue("/tmp/recovery.json");
      let text = oldText;
      const savedTexts: string[] = [];
      const editorSession = useEditorSessionStore.getState();
      const externalWrites = useExternalWriteStore.getState();
      const save = vi.fn(async () => {
        if (text === oldText) throw new Error("ディスク容量不足");
        savedTexts.push(text);
        editorSession.setDocumentDirty(documentKey, false, instanceId);
      });
      const { result, unmount } = renderHook(() => {
        const autoSave = useAutoSave(save, 60_000, {
          documentKey: () => documentKey,
        });
        const { cancel, pause, resume } = autoSave;
        const hasConflict = useExternalWriteStore((state) =>
          state.conflicts.some(
            (entry) =>
              externalDocumentStateKey(entry.documentKey ?? entry.sceneId) ===
              externalDocumentStateKey(documentKey),
          ),
        );

        // ペインと同じく、衝突を消すと購読側の effect で一時停止が解除される。
        useEffect(() => {
          if (hasConflict) pause();
          else resume();
        }, [hasConflict, pause, resume]);
        useEffect(() => {
          const discard = () => {
            cancel();
            editorSession.setDocumentDirty(documentKey, false, instanceId);
            externalWrites.shiftConflict(documentKey);
          };
          registerDiscardHandler(documentKey, instanceId, discard);
          registerRecoveryDraftProvider(documentKey, instanceId, () =>
            editorSession.isDocumentDirty(documentKey)
              ? { plainText: text, prosemirror: { type: "doc" } }
              : null,
          );
          return () => {
            unregisterDiscardHandler(documentKey, instanceId, discard);
            unregisterRecoveryDraftProvider(documentKey, instanceId);
          };
        }, [cancel]);
        return autoSave;
      });

      try {
        act(() => {
          editorSession.setDocumentDirty(documentKey, true, instanceId);
          expect(result.current.schedule()).toBe(true);
          if (conflict) {
            externalWrites.pushConflict({
              documentKey,
              sceneId: documentKey.id,
              domain: "scene",
              opType: "update",
              entityId: documentKey.id,
            });
          }
        });

        const error: unknown = await flushStrictQuiescence().catch(
          (failure: unknown) => failure,
        );
        expect(error).toBeInstanceOf(StrictQuiescenceError);
        expect((error as StrictQuiescenceError).failures).toContainEqual(
          expect.objectContaining({
            stage: "autosave",
            originalError: expect.objectContaining({
              message: conflict
                ? "AutoSave is paused by an unresolved external edit conflict"
                : "ディスク容量不足",
            }),
          }),
        );
        expect(save).toHaveBeenCalledTimes(conflict ? 0 : 1);
        expect(result.current.status()).toBe("unsaved");

        const retry = vi
          .fn()
          .mockRejectedValue(new Error("切替先の読み込み失敗"));
        notifySwitchFailure(error, "切替を中断しました", retry);
        const action = vi.mocked(toast.error).mock.lastCall?.[1]?.action;
        if (
          !action ||
          typeof action !== "object" ||
          !("onClick" in action) ||
          typeof action.onClick !== "function"
        ) {
          throw new Error("切替通知に操作がありません");
        }
        const onClick = action.onClick;
        await act(async () => {
          Reflect.apply(onClick, action, []);
        });

        expect(retry).toHaveBeenCalledOnce();
        expect(saveTextFile).toHaveBeenCalledOnce();
        expect(result.current.status()).toBe("clean");
        expect(editorSession.isDocumentDirty(documentKey)).toBe(false);
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);

        await act(async () => {
          text = newText;
          editorSession.setDocumentDirty(documentKey, true, instanceId);
          expect(result.current.schedule()).toBe(true);
          await result.current.flush();
        });

        expect(savedTexts).toEqual([newText]);
        expect(result.current.status()).toBe("clean");
        expect(editorSession.isDocumentDirty(documentKey)).toBe(false);
      } finally {
        result.current.cancel();
        unmount();
        editorSession.setDocumentDirty(documentKey, false, instanceId);
        externalWrites.shiftConflict(documentKey);
      }
    },
  );
});
