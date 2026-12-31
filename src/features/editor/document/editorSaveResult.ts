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

/** 前倒しの当該面だけが使う報告口。全員の決着時にも同じ面か照合する。 */
export interface SaveAheadReporting {
  report?: (result: SaveAheadResult) => void;
  checkSurface?: (check: (savedVersion?: number) => boolean) => void;
}

export type DocumentSaveAggregate =
  | { kind: "all-persisted" }
  | { kind: "unneeded" }
  | {
      kind: "unsettled";
      reason:
        | "missing-surface"
        | "retired"
        | "failed"
        | "surface-changed"
        | "exclusive";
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
