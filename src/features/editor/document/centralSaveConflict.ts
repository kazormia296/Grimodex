import { CodexVersionConflictError } from "@/features/codex/occ";
import { PhaseVersionConflictError } from "@/features/codex/phaseOcc";
import { SnippetVersionConflictError } from "@/features/snippets/occ";
import { IpcInvokeError } from "@/lib/tauri";
import { AlreadyNotifiedSaveError } from "./saveErrors";
import type { LoadedEditorBinding } from "./types";

function isEventVersionMismatch(error: unknown, id: string, base: number) {
  if (
    !(error instanceof IpcInvokeError) ||
    error.command !== "event_update" ||
    error.code !== "UNKNOWN" ||
    !Number.isInteger(base)
  ) {
    return false;
  }
  const prefix = `event '${id}' version conflict: expected ${base}, found `;
  const actual = error.message.slice(prefix.length);
  return (
    error.message.startsWith(prefix) &&
    /^-?\d+$/.test(actual) &&
    Number(actual) !== base
  );
}

export { isEventVersionMismatch };
export function centralSaveConflict(
  binding: LoadedEditorBinding,
  error: unknown,
) {
  const { kind, id, loadedVersion } = binding;
  if (
    kind === "chronicle-event" &&
    isEventVersionMismatch(error, id, loadedVersion)
  ) {
    return { domain: "event", opType: "event.update", entityId: id };
  }
  const cause = error instanceof AlreadyNotifiedSaveError ? error.cause : null;
  if (
    kind === "snippet" &&
    cause instanceof SnippetVersionConflictError &&
    cause.nativeMismatch
  ) {
    return { domain: "snippet", opType: "snippet.update", entityId: id };
  }
  if (
    kind === "codex" &&
    ((cause instanceof CodexVersionConflictError && cause.nativeMismatch) ||
      (cause instanceof PhaseVersionConflictError &&
        String(cause.cause) === "phase version conflict"))
  ) {
    return {
      domain: "codex",
      opType: binding.phaseId ? "phase.update" : "entry.update",
      entityId: binding.phaseId ?? id,
    };
  }
  return null;
}
