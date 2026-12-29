import type {
  LinkRestoreResult,
  LinkSnapshot,
} from "@/../electron/shared/ipcContract";
import { invoke } from "@/lib/tauri";
import { CODEX_HISTORY_CONTENT_ADDED, hasIpcErrorCode } from "@/lib/ipcOutcome";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { requiredControlsForRoute } from "@/features/narrative-semantic-core/contracts/mutationAuthority";
import { runOrdinaryTimelapseBodyReplacement } from "@/features/timelapse/bodyWriteMode";

const pendingReplayRequestIds = new Map<string, string>();

/**
 * 再生の応答が返した、同じ取引で書いた行の版。対象の取り消し・やり直しの ID が一致し、
 * 版が整数の時だけ返す。書かなかった時や古い応答には版が無いので undefined。
 */
function writtenVersionOf(
  journalId: string,
  response: unknown,
): number | undefined {
  if (typeof response !== "object" || response === null) return undefined;
  const { undoJournalId, resultVersion } = response as {
    undoJournalId?: unknown;
    resultVersion?: unknown;
  };
  if (undoJournalId !== journalId) return undefined;
  return typeof resultVersion === "number" &&
    Number.isSafeInteger(resultVersion)
    ? resultVersion
    : undefined;
}

function replayRequestKey(
  projectId: string,
  journalId: string,
  direction: "undo" | "redo",
): string {
  return `${projectId}\0${journalId}\0${direction}`;
}

type ReplayLinks = { linkReceiptId?: string } | { collectLinks: true };
type ReplayReceipt = LinkRestoreResult & { linkSnapshot?: LinkSnapshot };

export function applyUndoJournal(
  journalId: string,
  direction: "undo" | "redo",
  explicitRequestId?: string,
): Promise<number | undefined>;
export function applyUndoJournal(
  journalId: string,
  direction: "undo" | "redo",
  links: ReplayLinks,
): Promise<ReplayReceipt | undefined>;
export async function applyUndoJournal(
  journalId: string,
  direction: "undo" | "redo",
  options?: string | ReplayLinks,
): Promise<number | undefined | ReplayReceipt> {
  const projectId = getCurrentProjectId();
  const explicitRequestId = typeof options === "string" ? options : undefined;
  const links = typeof options === "object" ? options : undefined;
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
          const response = await invoke<
            ReplayReceipt & { undoJournalId: string }
          >("agent_apply_undo_journal", {
            payload: {
              ...links,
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
          if (links)
            return response?.undoJournalId === journalId ? response : undefined;
          return writtenVersionOf(journalId, response);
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
      project: async (written) => written,
    },
  );
}
