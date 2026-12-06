import { candidateKey } from "../codexCandidates";
import { parseAliases } from "../codexMatcher";
import type {
  CodexEntityReviewProposal,
  CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import {
  isLearnedRuleChangeBlocked,
  isLearnedRuleConflictShown,
} from "../extraction/learnedRuleChange";
import type { IdentityCorrectionRuleRevisionRow } from "../identityCorrectionApi";

/** 「次からも覚える」の対象（確認画面で今の提案が出す区画に要る値）。 */
export interface RememberRuleTarget {
  /** 規則の表記（提案の表示名。解析が規則を引く表記と同じ）。 */
  readonly surface: string;
  /** 結び先の Codex 項目の ID。 */
  readonly entryId: string;
  /** 結び先の項目の名前（区画の文に出す）。 */
  readonly name: string;
}

/**
 * 提案の表示名が、根拠の引用（正確な一致のもの。表記が本文のまま入る）に入っているか。提案は元の
 * 表記を持たないので、名前を直して本文に無い表記になった提案を、これで見分ける。
 */
export function surfaceInEvidence(
  proposal: CodexEntityReviewProposal,
): boolean {
  const surfaceKey = candidateKey(proposal.displayTitle);
  return (
    surfaceKey !== "" &&
    proposal.evidence.some(
      (row) =>
        (row.method === "exact" || row.method === "exact-with-context") &&
        candidateKey(row.quote).includes(surfaceKey),
    )
  );
}

/**
 * 「次からも覚える」を出せる提案か。既存の項目に結んである提案で、その表記が結び先の名前・別名の
 * どちらでもないものだけ（名前か別名と同じ表記は、覚えなくても次の解析で結ばれる）。
 * 取り込み済み、拒否した提案、覚えた規則が変わった／食い違う提案、名前を直して本文に無い表記に
 * なった提案には出さない。
 */
export function rememberRuleTarget(
  proposal: CodexEntityReviewProposal,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
): RememberRuleTarget | null {
  if (!catalog || proposal.application || proposal.status === "rejected") {
    return null;
  }
  if (
    isLearnedRuleChangeBlocked(proposal) ||
    isLearnedRuleConflictShown(proposal)
  ) {
    return null;
  }
  const binding = proposal.proposal.payload.binding;
  if (binding.kind !== "bind-existing") return null;
  const surfaceKey = candidateKey(proposal.displayTitle);
  if (surfaceKey === "") return null;
  // 作者が名前を直した提案は、表示名が本文の表記ではない。その表記を覚えても次の解析は引かないので、
  // 根拠の引用（表記が本文のまま入る）に表記がある提案だけに出す。
  if (!surfaceInEvidence(proposal)) return null;
  const target = catalog.entities.find(
    (entity) => entity.ref === binding.entityRef,
  );
  if (!target?.sourceKey) return null;
  const knownKeys = [
    target.name,
    ...parseAliases(target.aliases ? [...target.aliases] : null),
  ].map(candidateKey);
  if (knownKeys.includes(surfaceKey)) return null;
  return {
    surface: proposal.displayTitle,
    entryId: target.sourceKey,
    name: target.name,
  };
}

/** 今の規則から決まる、区画の形。出さない時は null。 */
export type RememberRuleState =
  | { readonly kind: "learn" }
  | {
      readonly kind: "replace";
      /** 置き換える作品全体の規則の、今の版の ID。 */
      readonly previousRevisionId: string;
      /** その規則が今結んでいる項目の ID。 */
      readonly previousEntryId: string;
    };

/**
 * 今の規則の一覧（`identity_correction_rules_list`。今の版だけ）から、区画の形を決める。
 * 表記は Native の照合と同じ正規化（`candidateKey`）で比べる。
 * - この表記の場面ごとの規則がある（結び先が消えていても、その場面は結ばれないままになる）：出さない。
 * - 作品全体の規則が、結び先の項目の残っているものとして無い：覚える。
 * - 作品全体の規則が 1 つで、別の項目を指す：置き換えて覚える。同じ項目を指す：出さない。
 * - 作品全体の規則が 2 つ以上：食い違いなので出さない。
 * 結び先が消えた作品全体の規則は、Native も使わないので数えない。
 */
export function rememberRuleState(
  rules: readonly IdentityCorrectionRuleRevisionRow[],
  surface: string,
  entryId: string,
  existingEntryIds: ReadonlySet<string>,
): RememberRuleState | null {
  const key = candidateKey(surface);
  const sameSurface = rules.filter(
    (rule) =>
      rule.kind === "must-link-surface" &&
      rule.state === "active" &&
      typeof rule.surface_text === "string" &&
      candidateKey(rule.surface_text) === key,
  );
  if (sameSurface.some((rule) => rule.scope_kind === "exact")) return null;
  const live = sameSurface.filter(
    (rule) => rule.entry_id !== null && existingEntryIds.has(rule.entry_id),
  );
  if (live.length === 0) return { kind: "learn" };
  if (live.length > 1) return null;
  const [rule] = live;
  if (!rule || rule.entry_id === null || rule.entry_id === entryId) return null;
  return {
    kind: "replace",
    previousRevisionId: rule.id,
    previousEntryId: rule.entry_id,
  };
}
