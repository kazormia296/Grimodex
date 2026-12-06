import type {
  CodexEntityReviewProposal,
  CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import { candidateKey } from "../codexCandidates";
import {
  isLearnedRuleChangeBlocked,
  isLearnedRuleConflictShown,
} from "../extraction/learnedRuleChange";
import type { IdentityCorrectionRuleRevisionRow } from "../identityCorrectionApi";
import { rememberRuleState, surfaceInEvidence } from "./rememberRule";

/** 結び先の選び直しの候補の項目（解析時の名簿にある項目だけ）。 */
export interface RebindRuleCandidate {
  readonly ref: string;
  /** Codex 項目の ID（規則に入れる）。 */
  readonly entryId: string;
  readonly name: string;
}

/** 選び直しの対象の提案（「規則で結んだ」提案）に要る値。 */
export interface RebindRuleTarget {
  /** 規則の表記（提案の表示名。解析が規則を引く表記と同じ）。 */
  readonly surface: string;
  /** 今の結び先の項目の ID と名前。 */
  readonly currentEntryId: string;
  readonly currentName: string;
  /** 新しい結び先にできる項目（今の結び先を除く）。 */
  readonly candidates: readonly RebindRuleCandidate[];
  /** 根拠のある場面（重複なし、出てくる順）。「この場面だけ例外」の候補。 */
  readonly scenes: readonly { readonly id: string; readonly title: string }[];
}

/**
 * 結び先を選び直せる提案か。今の版の結び先が規則で決まった提案（`learnedRuleBound`）で、取り込み済み・
 * 拒否・覚えた規則が変わった／食い違う提案には出さない（未確認・保留・承認済みの提案には出す。承認済みは
 * 結び先を変えると承認前に戻る）。表記が根拠の引用に無い提案（名前を直した提案）にも出さない。
 */
export function rebindRuleTarget(
  proposal: CodexEntityReviewProposal,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
): RebindRuleTarget | null {
  if (
    !catalog ||
    proposal.learnedRuleBound !== true ||
    proposal.application ||
    proposal.status === "rejected" ||
    isLearnedRuleChangeBlocked(proposal) ||
    isLearnedRuleConflictShown(proposal) ||
    !surfaceInEvidence(proposal)
  ) {
    return null;
  }
  const binding = proposal.proposal.payload.binding;
  if (binding.kind !== "bind-existing") return null;
  const current = catalog.entities.find(
    (entity) => entity.ref === binding.entityRef,
  );
  if (!current?.sourceKey) return null;
  const candidates = catalog.entities.flatMap((entity) =>
    entity.ref !== current.ref && entity.sourceKey
      ? [{ ref: entity.ref, entryId: entity.sourceKey, name: entity.name }]
      : [],
  );
  if (candidates.length === 0) return null;
  const scenes: { id: string; title: string }[] = [];
  for (const row of proposal.evidence) {
    if (!row.sceneId || scenes.some((scene) => scene.id === row.sceneId)) {
      continue;
    }
    scenes.push({ id: row.sceneId, title: row.sceneTitle ?? row.sceneId });
  }
  return {
    surface: proposal.displayTitle,
    currentEntryId: current.sourceKey,
    currentName: current.name,
    candidates,
    scenes,
  };
}

/** 「覚えた規則も直す（作品全体）」：置き換える規則の、今の版の ID。出せない時は null。 */
export function rebindWholeChoice(
  rules: readonly IdentityCorrectionRuleRevisionRow[],
  target: RebindRuleTarget,
  newEntryId: string,
  existingEntryIds: ReadonlySet<string>,
): { readonly previousRevisionId: string } | null {
  const state = rememberRuleState(
    rules,
    target.surface,
    newEntryId,
    existingEntryIds,
  );
  // 今の結び先を決めている作品全体の規則が 1 つだけある時（場面ごとの規則・食い違いがあれば出さない）。
  if (
    state?.kind !== "replace" ||
    state.previousEntryId !== target.currentEntryId
  ) {
    return null;
  }
  return { previousRevisionId: state.previousRevisionId };
}

/** 「この場面だけ例外にする」の選び方（場面ごと）。 */
export interface RebindSceneChoice {
  /** 同じ表記・同じ場面の例外が既にあれば、置き換える版の ID。 */
  readonly previousRevisionId: string | null;
  /**
   * 根拠の場面が 1 つだけの提案は、すぐ結び直す。複数の場面に出る提案は今の仕組みでは場面ごとに
   * 分けられないので、規則だけ作り、次の解析から効かせる（当て直しは行わない）。
   */
  readonly immediate: boolean;
}

export function rebindSceneChoice(
  rules: readonly IdentityCorrectionRuleRevisionRow[],
  target: RebindRuleTarget,
  newEntryId: string,
  sceneId: string,
): RebindSceneChoice | null {
  if (!target.scenes.some((scene) => scene.id === sceneId)) return null;
  const key = candidateKey(target.surface);
  const same = rules.filter(
    (rule) =>
      rule.kind === "must-link-surface" &&
      rule.state === "active" &&
      rule.scope_kind === "exact" &&
      rule.scope_scene_id === sceneId &&
      typeof rule.surface_text === "string" &&
      candidateKey(rule.surface_text) === key,
  );
  if (same.length > 1) return null;
  const [previous] = same;
  if (previous?.entry_id === newEntryId) return null;
  return {
    previousRevisionId: previous?.id ?? null,
    immediate: target.scenes.length === 1,
  };
}
