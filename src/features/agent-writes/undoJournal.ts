import { invoke } from "@/lib/tauri";
import { CODEX_HISTORY_CONTENT_ADDED, hasIpcErrorCode } from "@/lib/ipcOutcome";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { requiredControlsForRoute } from "@/features/narrative-semantic-core/contracts/mutationAuthority";
import { runOrdinaryTimelapseBodyReplacement } from "@/features/timelapse/bodyWriteMode";

const pendingReplayRequestIds = new Map<string, string>();

function replayRequestKey(
  projectId: string,
  journalId: string,
  direction: "undo" | "redo",
): string {
  return `${projectId}\0${journalId}\0${direction}`;
}

export async function applyUndoJournal(
  journalId: string,
  direction: "undo" | "redo",
  explicitRequestId?: string,
): Promise<void> {
  const projectId = getCurrentProjectId();
  return runOrdinaryTimelapseBodyReplacement(
    { projectId },
    {
      commit: async () => {
        const key = replayRequestKey(projectId, journalId, direction);
        const requestId =
          explicitRequestId ??
          pendingReplayRequestIds.get(key) ??
          crypto.randomUUID();
        // Keep the identity across unresolved replies and refusals the history can retry.
        pendingReplayRequestIds.set(key, requestId);
        let releaseRequestId = false;
        try {
          await invoke("agent_apply_undo_journal", {
            payload: {
              requestId,
              projectId,
              sessionId: getRecorderSessionId(),
              journalId,
              direction,
              authorityRoute: "history-replay",
              origin: direction,
              caller: "undo-redo-command",
              controls: [...requiredControlsForRoute("history-replay")],
            },
          });
          releaseRequestId = true;
        } catch (error) {
          releaseRequestId = hasIpcErrorCode(
            error,
            CODEX_HISTORY_CONTENT_ADDED,
          );
          throw error;
        } finally {
          if (
            releaseRequestId &&
            pendingReplayRequestIds.get(key) === requestId
          ) {
            pendingReplayRequestIds.delete(key);
          }
        }
      },
      project: async () => undefined,
    },
  );
}
