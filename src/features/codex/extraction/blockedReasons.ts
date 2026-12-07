import type { TFunction } from "i18next";

export const BLOCKED_REASON_EVIDENCE_UNRESOLVED =
  "根拠が未解決です。再抽出して根拠を確認してください";
export const BLOCKED_REASON_RELATION_EXISTS =
  "既に同じ関係が登録されています（適用不要）";
export const BLOCKED_REASON_RELATION_SELF =
  "両端が同じ Codex 項目のため、登録できません";
export const BLOCKED_REASON_RELATION_DUPLICATE = "同じ内容の関係を承認済みです";
export const BLOCKED_REASON_LEARNED_RULE_CHANGED =
  "覚えた規則が変わっています。もう一度解析してください";
export const BLOCKED_REASON_IDENTITY_RULE_EXCLUDED =
  "NEX_CODEX_IDENTITY_RULE_EXCLUDED";

export class CodexIdentityRuleExcludedError extends Error {
  constructor(proposalId: string, options?: ErrorOptions) {
    super(
      `Cannot approve Entity ${proposalId}: ${BLOCKED_REASON_IDENTITY_RULE_EXCLUDED}`,
      options,
    );
  }
}
export const BLOCKED_REASON_RELATION_ENDPOINTS =
  "先に両端の Entity proposal を承認してください";
export const BLOCKED_REASON_ENTRY_AMBIGUOUS =
  "既存 Entry 候補が複数あり、Binding が未解決です";
export const BLOCKED_REASON_DETAIL_UNMAPPED = "Detail 定義が未割当です";
export const BLOCKED_REASON_PHASE_AMBIGUOUS = "既存 Phase 候補が複数あります";

const BLOCKED_REASON_KEYS = {
  [BLOCKED_REASON_EVIDENCE_UNRESOLVED]: "evidenceUnresolved",
  [BLOCKED_REASON_RELATION_EXISTS]: "relationExists",
  [BLOCKED_REASON_RELATION_SELF]: "relationSelf",
  [BLOCKED_REASON_RELATION_DUPLICATE]: "relationDuplicate",
  [BLOCKED_REASON_LEARNED_RULE_CHANGED]: "learnedRuleChanged",
  [BLOCKED_REASON_IDENTITY_RULE_EXCLUDED]: "identityRuleExcluded",
  [BLOCKED_REASON_RELATION_ENDPOINTS]: "relationEndpoints",
  [BLOCKED_REASON_ENTRY_AMBIGUOUS]: "entryAmbiguous",
  [BLOCKED_REASON_DETAIL_UNMAPPED]: "detailUnmapped",
  [BLOCKED_REASON_PHASE_AMBIGUOUS]: "phaseAmbiguous",
} as const;

export function localizeBlockedReason(
  reason: string | undefined,
  t: TFunction,
): string | undefined {
  if (reason === undefined) return undefined;
  const key = BLOCKED_REASON_KEYS[reason as keyof typeof BLOCKED_REASON_KEYS];
  return key ? t(`codex.structureReview.blockedReason.${key}`) : reason;
}
