import type { ResolvableCodexContextEntry } from "@/../electron/shared/readDomain/features/codex/context/resolvedCodexContext";

/**
 * 年表の抽出に Codex の文を渡す前の計画の型（第 1 段）。
 *
 * 計画は文（summary・content）を持たない。出力は、項目の ID・理由・字数・適用した Phase の ID・
 * mode と、落とした数だけ。送信と保存はしない。
 */

/** 本文での名指しの種類。name は正式名、alias は別名。 */
export type ChronicleExtractionMentionKind = "name" | "alias";

/** 計画の対象になる項目。name は並べ替えにだけ使い、計画には出さない。 */
export type ChronicleExtractionContextEntry = ResolvableCodexContextEntry & {
  readonly name: string;
};

/**
 * 名指しのあった項目を落とした理由。名指しの無い項目は数えない。
 * - hidden：AI 除外（hidden、不明な mode、解決できない場面、解決後の文が無い）。
 * - mode-not-triggered：本文の名指しでは、解決後の mode の文を渡せない（suppress など）。
 * - entry-not-provided：名指しがあるが、渡された項目の行に無い。
 * - over-char-budget：1 項目の字数の上限を超えた（切らずに落とす）。
 * - over-entry-budget：項目数の上限を超えた。
 */
export type ChronicleExtractionContextDropReason =
  | "hidden"
  | "mode-not-triggered"
  | "entry-not-provided"
  | "over-char-budget"
  | "over-entry-budget";

/** 上限。値は計測の後に決める。計画の関数は既定の値を持たない。 */
export interface ChronicleExtractionBudget {
  /** 計画に入れる項目数の上限（0 以上の安全な整数）。 */
  readonly maxEntries: number;
  /** 1 項目の字数（summary と content の合計）の上限（0 以上の安全な整数）。 */
  readonly maxCharsPerEntry: number;
}

export interface ChronicleExtractionContextPlanEntry {
  readonly entryId: string;
  /** 本文での名指し。計画に入るのは、この理由で渡してよい項目だけ。 */
  readonly reason: "current-mention";
  /** 名指しの強さ。name の方が alias より強い。 */
  readonly mentionKind: ChronicleExtractionMentionKind;
  /** Phase 解決後の mode（解決結果が無ければ base の mode）。 */
  readonly mode: string;
  /** 解除の判定で適用した Phase の ID（解除が無ければ空）。 */
  readonly appliedPhaseIds: readonly string[];
  /** 渡す文の字数（summary と content の合計）。文そのものは含まない。 */
  readonly charCount: number;
}

export interface ChronicleExtractionContextPlan {
  /** 渡してよい項目。並びは名指しの強さ、name、id の順。 */
  readonly included: readonly ChronicleExtractionContextPlanEntry[];
  /** 落とした数（理由ごと）。ID は含まない。 */
  readonly dropped: Readonly<
    Record<ChronicleExtractionContextDropReason, number>
  >;
}
