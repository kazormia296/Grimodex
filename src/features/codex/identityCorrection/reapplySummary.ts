import type { IdentityCorrectionRuleReapplyResult } from "../../../../electron/shared/ipcContract";

/** 当て直しで直さなかった提案の理由（確認済みの知らせの語。0 件の理由は出さない）。 */
export type NotFixedReason =
  | "approved"
  | "held"
  | "authorEdited"
  | "stale"
  | "relatedDecided"
  | "conflict"
  | "unavailable";

export interface ReapplySummary {
  /** 結び先を直した確認待ちの件数（規則で結んだ分と、元の結び先に戻した分）。 */
  readonly fixed: number;
  /** 直さなかった提案を、理由ごとに（件数が 0 の理由は含めない）。 */
  readonly notFixed: readonly {
    readonly reason: NotFixedReason;
    readonly count: number;
  }[];
}

/**
 * 当て直しの件数から、知らせに出す形を作る。結び先が変わらなかった提案（unchanged）は
 * 「直さなかった」に数えない（直す必要が無かったため）。
 */
export function summarizeReapply(
  counts: IdentityCorrectionRuleReapplyResult["counts"],
): ReapplySummary {
  const rows: readonly { reason: NotFixedReason; count: number }[] = [
    { reason: "approved", count: counts.approved },
    { reason: "held", count: counts.heldByAuthor },
    { reason: "authorEdited", count: counts.authorEdited },
    { reason: "stale", count: counts.stale },
    { reason: "relatedDecided", count: counts.relatedDecided },
    { reason: "conflict", count: counts.conflict + counts.sceneSplit },
    {
      reason: "unavailable",
      count: counts.entryUnavailable + counts.unsupported,
    },
  ];
  return {
    fixed: counts.bound + counts.restored,
    notFixed: rows.filter((row) => row.count > 0),
  };
}
