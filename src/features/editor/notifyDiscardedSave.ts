import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { documentKeyFromBinding } from "./document/documentKey";
import type { LoadedEditorBinding } from "./document/types";

/**
 * 「保存せず閉じる」の後に書き終わった保存を、外の書込みと同じに知らせる。開いている
 * 画面と詳細欄は、打っていなければ読み直し、打っていれば競合の帯を出す。
 */
export function notifyDiscardedSave(
  binding: Exclude<LoadedEditorBinding, { kind: "tree" }>,
): void {
  const notifications = {
    snippet: { domain: "snippet", opType: "snippet.update" },
    "chronicle-event": { domain: "event", opType: "event.update" },
    codex: { domain: "codex", opType: "entry.update" },
  };
  notifySameRendererDocumentWrite(
    documentKeyFromBinding(binding),
    binding.kind === "codex" && binding.phaseId !== null
      ? { domain: "codex", opType: "phase.update" }
      : notifications[binding.kind],
  );
}
