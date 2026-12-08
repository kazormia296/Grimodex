import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import { announcePersistedBinding } from "@/features/editor/editorSaveRegistry";
import { debugLog, errorDetail } from "@/lib/debugLog";

/**
 * 開いている面の欄が値を持たない自分の書込み（親の付け外し）と、本文を変えない断片の
 * 取り消しを、版で知らせる。`written` は、その書込みが書いた版と確かめたものを渡す。
 * 受け手は、手元の版が 1 つ前の時だけ進む。
 */
export function announceOwnWrite(
  kind: "codex" | "snippet",
  id: string,
  written: number,
): void {
  const key =
    kind === "codex"
      ? ({ kind, id, phaseId: null } as const)
      : ({ kind, id } as const);
  try {
    announcePersistedBinding(
      key,
      createEditorInstanceId("own-write"),
      { ...key, loadedVersion: written },
      undefined,
      undefined,
      written - 1,
      written - 1,
    );
  } catch (error) {
    // 書込みは済んでいる。通知の失敗で、取り消しなどを失敗にしない。
    debugLog.warn("OwnWrite", "announce failed", errorDetail(error));
  }
}
