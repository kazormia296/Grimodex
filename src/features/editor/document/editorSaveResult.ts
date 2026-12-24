/** Result of one editor persistence attempt. */
export interface EditorSaveAttemptResult {
  /** The durable write committed. */
  persisted: boolean;
  /** The saved generation was still current when the write completed. */
  committed: boolean;
  version?: number;
}

export type SaveAheadResult =
  | { kind: "unneeded" }
  | { kind: "settled"; version: number }
  | {
      kind: "unsettled";
      reason: "not-issued" | "other-save" | "failed" | "changed";
    };

/**
 * Recovery drafts are safe to discard only after the write committed for the
 * generation that initiated it. A later edit keeps the draft recoverable even
 * though the earlier document version reached durable storage.
 */
export function shouldClearRetainedEditorRecoveryDraft(
  result: EditorSaveAttemptResult,
): boolean {
  return result.persisted && result.committed;
}
