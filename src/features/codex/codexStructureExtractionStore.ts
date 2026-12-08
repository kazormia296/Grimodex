import { create } from "zustand";
import type { BindCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import type { BindCodexPhaseProposal } from "@/features/narrative-extraction/proposals/bindCodexPhaseProposal";
import type { CreateCodexRelationProposal } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import type { SetCodexBaseDetailProposal } from "@/features/narrative-extraction/proposals/setCodexBaseDetailProposal";
import type { PhasePersistenceDecision } from "@/features/narrative-extraction/ir/inferences/phaseBoundary";
import type { ProjectedDetailValue } from "@/features/codex/details/semanticBindingTypes";
import type {
  NarrativeExtractionRunStatus,
  NarrativeExtractionTaskCounts,
  NarrativeProposalStatus,
} from "@/features/narrative-extraction/runtime/types";
import type { MutationAuthority } from "@/features/concurrency/mutationAuthority";
import type { ExistingEntityCatalogRecord } from "./extraction/existingEntityMatcher";
import type { ExistingRelationCatalogRecord } from "./extraction/existingRelationMatcher";
import type { KnowledgeTypeCatalogRecord } from "./extraction/entityResolver";
import {
  rematchCodexRelationProposals,
  relationEndpointsReady,
} from "./extraction/relationApplicability";
import { isLearnedRuleChangeBlocked } from "./extraction/learnedRuleChange";
import { refreshEntityBindSafety } from "./extraction/entityBulkSafety";
import {
  patchBindCodexEntityPayload,
  rebindBindCodexEntityPayload,
  resolveBindCodexEntityPayload,
  type BindCodexEntityPayloadPatch,
} from "./extraction/reviewEditPayload";

export { relationEndpointsReady };

export interface StartCodexStructureExtractionRequest {
  readonly projectId: string;
  readonly folderId: string;
  readonly language?: string;
  readonly sceneIds: readonly string[];
  readonly authority: MutationAuthority;
  readonly workspacePath: string;
  readonly openRevision: number;
  readonly existingEntries?: readonly ExistingEntityCatalogRecord[];
  readonly typeCatalog?: readonly KnowledgeTypeCatalogRecord[];
  /** Existing Codex Relations for already-satisfied semantic matching. */
  readonly existingRelations?: readonly ExistingRelationCatalogRecord[];
  readonly useAi?: boolean;
}

export interface CodexStructureExtractionCoverageGap {
  readonly windowId?: string;
  readonly sourceRef?: string;
  readonly reason: string;
}

export interface CodexStructureExtractionCoverage {
  readonly mode?: string;
  readonly documentCount?: number;
  readonly windowCount?: number;
  readonly completedWindows?: number;
  readonly gaps?: readonly CodexStructureExtractionCoverageGap[];
}

/**
 * Safe bulk-approve gates for Entity Binding (spec §22).
 * Relation bulk approve is disabled in v1.
 *
 * 一括承認の対象は 2 通り（{@link isSafeForCodexEntityBulkApprove}）：
 * 新規作成（下の 7 つの旗）と、完全一致の既存への結び付け（`existingExactBind` ほか）。
 * 結び付けを承認できるのは `bulkApproveSafeCodexStructureProposals`（Native の revision・decision と
 * 今の Codex での再検査を通る）だけ。この store の `bulkApproveSafe` は新規作成だけを反転する。
 */
export interface CodexEntityProposalSafetyFlags {
  readonly identityRuleExclusionApplied?: boolean;
  readonly evidenceExact: boolean;
  readonly typeResolved: boolean;
  readonly noExistingCandidates: boolean;
  readonly explicitProperName: boolean;
  readonly explicitAliasesOnly: boolean;
  readonly noRelationDeps: boolean;
  /** create-new の一括の条件。既存への結び付けは `existingExactBind` の側で判定する。 */
  readonly createNew: boolean;
  /**
   * 完全一致の既存 Entry への結び付けで、読まずに通せる静的な条件を満たす（設計 §3.2 の 3 の
   * (a)(b)(c)(f)(g)(h)）。`refreshEntityBindSafety` が catalog から引き直す。
   * 今の Codex での再検査は一括承認の実行時（`bulkApproveSafeCodexStructureProposals`）。
   */
  readonly existingExactBind: boolean;
  /**
   * (e) この実体を端点・依存に持つ関係・Phase・Base Detail の提案が無い。
   * `existingExactBind` の側だけに効く（新規作成の一括は `noRelationDeps` のまま変えない）。
   */
  readonly existingBindNoDependents: boolean;
}

export interface CodexReviewEvidenceQuote {
  readonly anchorId: string;
  readonly quote: string;
  readonly documentRef: string;
  readonly sceneId?: string;
  readonly sceneTitle?: string;
  readonly method: "exact" | "exact-with-context" | "fragmented" | "unknown";
  readonly blocked?: boolean;
  /**
   * Document-global UTF-16 range of this Relation window (prefix+surface+suffix).
   * Used to merge overlapping co-mention contexts; quote string alone is not identity.
   */
  readonly canonicalRange?: { readonly start: number; readonly end: number };
}

export interface CodexCompiledDomainOperation {
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface CodexReviewProposalApplication {
  readonly revisionId: string;
  readonly appliedEntityKind: string;
  readonly appliedEntityId: string;
}

/** 前の解析の判断の引き継ぎの結果。 */
export interface CodexStructureCarryoverNotice {
  /** 写した提案の数。 */
  readonly applied: number;
  /** 直前の解析の判断のうち、同じ提案が無いか中身が変わったため写さなかった数。 */
  readonly skipped: number;
  /** 保存の失敗や別名の安全確認で写せなかった数。 */
  readonly failed: number;
  /** 古い解析の判断を上限で読み残した。 */
  readonly truncated: boolean;
  /** 前の解析を読めず、何も写していない。 */
  readonly unavailable?: true;
}

export interface CodexEntityReviewProposal {
  readonly proposalId: string;
  readonly revisionId: string | null;
  readonly reconciliationEnvelopeDigest?: string | null;
  readonly proposalKey: string;
  readonly status: NarrativeProposalStatus;
  readonly applicability: "applicable" | "blocked";
  readonly displayTitle: string;
  /** The surface passed to identity resolution before any author edits. */
  readonly originSurface?: string;
  readonly proposal: BindCodexEntityProposal;
  readonly evidence: readonly CodexReviewEvidenceQuote[];
  readonly safety: CodexEntityProposalSafetyFlags;
  readonly blockedReason?: string;
  readonly hypothesisId?: string;
  /**
   * Compiled Domain Operation locked at approve time.
   * Apply must reuse this payload so Native revision digests match.
   */
  readonly compiledOperation?: CodexCompiledDomainOperation | null;
  /** Set after Native Apply; cold-start must not re-send these proposals. */
  readonly application?: CodexReviewProposalApplication | null;
  /**
   * 一括承認で、読まずに通した完全一致の結び付け。decision の記録（decisionJson）から復元できる。
   * 作者が 1 件ずつ承認し直すと外れる。見返す一覧（T3）の対象。
   */
  readonly bulkApprovedExactBind?: boolean;
  /**
   * Apply の前に、結び先の版が古い・条件が変わったとして承認前へ戻された。作者が今の版で
   * 承認し直すまで Apply に入らない。decision の記録（decisionJson）から復元できる。
   */
  readonly staleBind?: boolean;
  /** `staleBind` の原因（decisionJson.cause）。結び先が見つからないときは文言を分ける。 */
  readonly staleBindCause?: string;
  /**
   * 前の解析の判断を写した提案（画面の印）。作者が手を加えると外れる。開き直した時は
   * 前の解析の読み取り（Native）から付け直す。
   */
  readonly carriedOver?: boolean;
  /**
   * 覚えた訂正の規則が変わった（Native の読み取り）。開き直しで付く。扱いは
   * `isLearnedRuleChangeBlocked`。
   */
  readonly learnedRuleChanged?: boolean;
  /** 現行の負の規則が、今の表記と既存項目の結び付けを除外する。 */
  readonly identityRuleExcluded?: boolean;
  /** 照合時に負の規則で候補が除外され、個別の確認が必要。 */
  readonly identityRuleExclusionApplied?: boolean;
  /**
   * 同じ表記に、違う項目を指す覚えた規則が 2 つ以上当たり、規則を使わずに出している。
   * 解析した直後は規則の読み取りの結果から、開き直した時は規則を読み直して付く。
   * 表示だけで、承認は止めない。扱いは `isLearnedRuleConflictShown`。
   */
  readonly learnedRuleConflict?: boolean;
  /**
   * 今の版の結び先は、作者の訂正の規則で決まった（Native の読み取り。作者が結び先を選び直した版では
   * 外れる）。解析した直後と開き直した時に付く。
   */
  readonly learnedRuleBound?: boolean;
}

export interface CodexRelationReviewProposal {
  readonly proposalId: string;
  readonly revisionId: string | null;
  readonly reconciliationEnvelopeDigest?: string | null;
  readonly proposalKey: string;
  readonly status: NarrativeProposalStatus;
  readonly applicability: "applicable" | "blocked" | "already-satisfied";
  readonly displayTitle: string;
  readonly proposal: CreateCodexRelationProposal;
  readonly evidence: readonly CodexReviewEvidenceQuote[];
  readonly subjectLabel: string;
  readonly objectLabel: string;
  readonly blockedReason?: string;
  readonly hypothesisId?: string;
  readonly existingRelationRef?: string;
  readonly compiledOperation?: CodexCompiledDomainOperation | null;
  /** Set after Native Apply; cold-start must not re-send these proposals. */
  readonly application?: CodexReviewProposalApplication | null;
}

export interface CodexStructureCatalogEntity {
  readonly ref: string;
  readonly sourceKey: string;
  readonly name: string;
  readonly typeRef: string;
  readonly expectedVersion?: number;
  readonly aliases?: readonly string[];
}

export interface CodexStructureCatalogType {
  readonly ref: string;
  readonly sourceKey: string;
  readonly slug: string;
  readonly label: string;
  readonly expectedVersion?: number;
}

export interface CodexStructureCatalogSnapshot {
  readonly entities: readonly CodexStructureCatalogEntity[];
  readonly types: readonly CodexStructureCatalogType[];
}

/**
 * Safe bulk-approve gates for Base Detail (Phase/Detail slice §34).
 * Excludes clear / summarized / unbound from bulk.
 */
export interface CodexBaseDetailProposalSafetyFlags {
  readonly timeless: boolean;
  readonly emptyExisting: boolean;
  readonly lossless: boolean;
  readonly bound: boolean;
  readonly notClear: boolean;
  readonly notSummarized: boolean;
}

/**
 * Safe bulk-approve gates for Phase bind (Phase/Detail slice §34).
 * Excludes clear / summarized / unbound / existing-phase-append from bulk.
 */
export interface CodexPhaseProposalSafetyFlags {
  readonly noSummaryOverride: boolean;
  readonly noConflict: boolean;
  readonly bound: boolean;
  readonly notClear: boolean;
  readonly notSummarized: boolean;
  readonly notExistingPhaseAppend: boolean;
}

export interface CodexDetailValueDelta {
  readonly definitionRef: string;
  readonly facetKey?: string;
  readonly previousDisplay: string;
  readonly nextDisplay: string;
  readonly writeKind: "set" | "clear" | "inherit";
}

export interface CodexBaseDetailReviewProposal {
  readonly proposalId: string;
  readonly revisionId: string | null;
  readonly reconciliationEnvelopeDigest?: string | null;
  readonly proposalKey: string;
  readonly status: NarrativeProposalStatus;
  readonly applicability: "applicable" | "blocked";
  readonly displayTitle: string;
  readonly proposal: SetCodexBaseDetailProposal;
  readonly evidence: readonly CodexReviewEvidenceQuote[];
  readonly safety: CodexBaseDetailProposalSafetyFlags;
  readonly entityLabel: string;
  readonly facetKey: string;
  readonly existingValue: ProjectedDetailValue | null;
  readonly unbound?: boolean;
  readonly blockedReason?: string;
  readonly application?: CodexReviewProposalApplication | null;
}

export interface CodexPhaseReviewProposal {
  readonly proposalId: string;
  readonly revisionId: string | null;
  readonly reconciliationEnvelopeDigest?: string | null;
  readonly proposalKey: string;
  readonly status: NarrativeProposalStatus;
  readonly applicability: "applicable" | "blocked";
  readonly displayTitle: string;
  readonly proposal: BindCodexPhaseProposal;
  readonly evidence: readonly CodexReviewEvidenceQuote[];
  readonly safety: CodexPhaseProposalSafetyFlags;
  readonly entityLabel: string;
  readonly persistence: PhasePersistenceDecision | null;
  readonly valueDeltas: readonly CodexDetailValueDelta[];
  readonly existingPhaseCandidates: readonly {
    readonly ref: string;
    readonly score: number;
  }[];
  readonly blockedReason?: string;
  readonly boundaryId?: string;
  readonly application?: CodexReviewProposalApplication | null;
}

/** 関係の呼び名として新規の人物の提案にしなかった種（live の診断。保存しない）。 */
export interface CodexStructureSkippedRelationalTerm {
  readonly surface: string;
  readonly kind: "kinship" | "second-person" | "third-person";
}

/** 候補画面で見送り（却下）済みのため、新しい提案にしなかった表記（打ち手 3）。 */
export interface CodexStructureFoldedDismissedSurface {
  readonly surface: string;
  /** 候補画面の却下集合のキー（`candidateKey(surface)`）。「戻す」で外す値。 */
  readonly key: string;
}

export interface CodexStructureExtractionReviewProjection {
  readonly runId: string;
  readonly projectId: string;
  readonly workspacePath: string | null;
  readonly openRevision: number | null;
  readonly proposalSetId: string | null;
  /** Folder that scoped the Run (cold-start restore / dialog select). */
  readonly folderId?: string | null;
  readonly status: NarrativeExtractionRunStatus;
  readonly coverage: CodexStructureExtractionCoverage;
  readonly taskCounts: NarrativeExtractionTaskCounts;
  readonly proposals: readonly CodexEntityReviewProposal[];
  readonly relationProposals: readonly CodexRelationReviewProposal[];
  readonly baseDetailProposals: readonly CodexBaseDetailReviewProposal[];
  readonly phaseProposals: readonly CodexPhaseReviewProposal[];
  readonly entityCount: number;
  readonly relationCount: number;
  readonly baseDetailCount: number;
  readonly phaseCount: number;
  readonly unresolvedCount: number;
  readonly approvedCount: number;
  /** Opaque K####/T#### → sourceKey/slug mapping for Apply. */
  readonly catalog: CodexStructureCatalogSnapshot | null;
  /** Existing Codex Relations for late already-satisfied rematch. */
  readonly existingRelations?: readonly ExistingRelationCatalogRecord[];
  /**
   * 関係の呼び名（続柄・二人称・三人称）に当たり、名簿にも結ばれなかった語。新規の人物の
   * 提案にしなかった分で、画面と診断にだけ出す。live の値で、native へは保存せず、
   * 復元した run には無い。
   */
  readonly skippedRelationalTerms?: readonly CodexStructureSkippedRelationalTerm[];
  /**
   * 候補画面で見送り済みで、名簿にも当たらなかったため提案にしなかった表記。
   * live の値で、native へは保存せず、復元した run には無い。
   */
  readonly foldedDismissedSurfaces?: readonly CodexStructureFoldedDismissedSurface[];
  /** 見送りの記録を読めず、畳まずに全件を出した run（live の診断）。 */
  readonly dismissalsUnavailable?: true;
  /** 訂正規則を読めず、規則なしとして処理した run（live の診断）。 */
  readonly identityCorrectionsUnavailable?: true;
  /** 規則の結び先が抽出名簿に無く、規則なしとして処理した表記数。 */
  readonly identityCorrectionRulesWithoutCatalogEntry?: number;
  /** 解析の直後に前の解析の判断を写した結果。件数と印だけを解析の記録に残す。 */
  readonly carryover?: CodexStructureCarryoverNotice;
}
/** 新規作成の一括承認の条件（従来どおり）。 */
export function isSafeCreateNewForCodexEntityBulkApprove(
  flags: CodexEntityProposalSafetyFlags,
): boolean {
  return (
    !flags.identityRuleExclusionApplied &&
    flags.evidenceExact &&
    flags.typeResolved &&
    flags.noExistingCandidates &&
    flags.explicitProperName &&
    flags.explicitAliasesOnly &&
    flags.noRelationDeps &&
    flags.createNew
  );
}

/**
 * 完全一致の既存 Entry への結び付けの一括承認の条件。(d) 根拠が全件完全一致、(e) 依存する提案が
 * 無い、残り (a)(b)(c)(f)(g)(h) は `existingExactBind`。
 */
export function isSafeExistingExactBindForCodexEntityBulkApprove(
  flags: CodexEntityProposalSafetyFlags,
): boolean {
  return (
    !flags.identityRuleExclusionApplied &&
    flags.existingExactBind &&
    flags.evidenceExact &&
    flags.existingBindNoDependents
  );
}

export function isSafeForCodexEntityBulkApprove(
  flags: CodexEntityProposalSafetyFlags,
): boolean {
  return (
    isSafeCreateNewForCodexEntityBulkApprove(flags) ||
    isSafeExistingExactBindForCodexEntityBulkApprove(flags)
  );
}

export function isSafeForCodexBaseDetailBulkApprove(
  flags: CodexBaseDetailProposalSafetyFlags,
): boolean {
  return (
    flags.timeless &&
    flags.emptyExisting &&
    flags.lossless &&
    flags.bound &&
    flags.notClear &&
    flags.notSummarized
  );
}

export function isSafeForCodexPhaseBulkApprove(
  flags: CodexPhaseProposalSafetyFlags,
): boolean {
  return (
    flags.noSummaryOverride &&
    flags.noConflict &&
    flags.bound &&
    flags.notClear &&
    flags.notSummarized &&
    flags.notExistingPhaseAppend
  );
}

export function buildCodexBaseDetailProposalSafetyFlags(args: {
  readonly temporalEligibility: "timeless" | "corpus-initial";
  readonly existingValue: ProjectedDetailValue | null;
  readonly evidenceMethods: readonly CodexReviewEvidenceQuote["method"][];
  readonly bound: boolean;
  readonly valueKind: ProjectedDetailValue["kind"];
  readonly summarized?: boolean;
}): CodexBaseDetailProposalSafetyFlags {
  const lossless =
    args.evidenceMethods.length > 0 &&
    args.evidenceMethods.every(
      (method) => method === "exact" || method === "exact-with-context",
    );
  const emptyExisting =
    args.existingValue === null || args.existingValue.kind === "clear";
  return {
    timeless: args.temporalEligibility === "timeless",
    emptyExisting,
    lossless,
    bound: args.bound,
    notClear: args.valueKind !== "clear",
    notSummarized: !(args.summarized ?? false),
  };
}

export function buildCodexPhaseProposalSafetyFlags(args: {
  readonly summaryOverrideKind: "leave" | "set";
  readonly bindingKind: BindCodexPhaseProposal["payload"]["binding"]["kind"];
  readonly hasConflict: boolean;
  readonly bound: boolean;
  readonly hasClearWrite: boolean;
}): CodexPhaseProposalSafetyFlags {
  const noSummaryOverride = args.summaryOverrideKind === "leave";
  return {
    noSummaryOverride,
    noConflict: !args.hasConflict,
    bound: args.bound,
    notClear: !args.hasClearWrite,
    notSummarized: noSummaryOverride,
    notExistingPhaseAppend: args.bindingKind !== "bind-existing",
  };
}

export function buildCodexEntityProposalSafetyFlags(args: {
  readonly bindingKind: BindCodexEntityProposal["payload"]["binding"]["kind"];
  readonly typeStatus: BindCodexEntityProposal["payload"]["typeResolution"]["status"];
  readonly evidenceMethods: readonly CodexReviewEvidenceQuote["method"][];
  readonly hasExistingCandidates: boolean;
  readonly hasProperNameMention: boolean;
  readonly aliasesAllExplicit: boolean;
  readonly hasRelationDeps?: boolean;
  readonly identityRuleExclusionApplied?: boolean;
}): CodexEntityProposalSafetyFlags {
  // existingExactBind／existingBindNoDependents は catalog と projection 全体が要るので、
  // ここでは保守側の既定値にし、refreshEntityBindSafety（setProjection・各 action・
  // 復元／live の組み立ての最後）が引き直す。
  const evidenceExact =
    args.evidenceMethods.length > 0 &&
    args.evidenceMethods.every(
      (method) => method === "exact" || method === "exact-with-context",
    );
  return {
    identityRuleExclusionApplied:
      args.identityRuleExclusionApplied || undefined,
    evidenceExact,
    typeResolved: args.typeStatus === "resolved",
    noExistingCandidates: !args.hasExistingCandidates,
    explicitProperName: args.hasProperNameMention,
    explicitAliasesOnly: args.aliasesAllExplicit,
    noRelationDeps: !(args.hasRelationDeps ?? false),
    createNew: args.bindingKind === "create-new",
    existingExactBind: false,
    existingBindNoDependents: false,
  };
}

const EMPTY_TASK_COUNTS: NarrativeExtractionTaskCounts = {
  queued: 0,
  running: 0,
  completed: 0,
  failed: 0,
  cancelled: 0,
};

interface CodexStructureExtractionState {
  projection: CodexStructureExtractionReviewProjection | null;
  selectedProposalId: string | null;
  selectedRelationProposalId: string | null;
  selectedBaseDetailProposalId: string | null;
  selectedPhaseProposalId: string | null;
  setProjection: (projection: CodexStructureExtractionReviewProjection) => void;
  clearProjection: () => void;
  clearIfScopeMismatch: (scope: {
    projectId: string;
    workspacePath: string;
    openRevision: number;
    folderId?: string;
  }) => void;
  selectProposal: (proposalId: string | null) => void;
  selectRelationProposal: (proposalId: string | null) => void;
  selectBaseDetailProposal: (proposalId: string | null) => void;
  selectPhaseProposal: (proposalId: string | null) => void;
  updateProposalStatus: (
    proposalId: string,
    status: NarrativeProposalStatus,
  ) => void;
  updateRelationProposalStatus: (
    proposalId: string,
    status: NarrativeProposalStatus,
  ) => void;
  updateBaseDetailProposalStatus: (
    proposalId: string,
    status: NarrativeProposalStatus,
  ) => void;
  updatePhaseProposalStatus: (
    proposalId: string,
    status: NarrativeProposalStatus,
  ) => void;
  /**
   * Resolve unresolved binding to create-new or bind-existing.
   * Resets status to unreviewed (revision required).
   */
  resolveBinding: (
    proposalId: string,
    resolution:
      | { readonly kind: "create-new" }
      | { readonly kind: "bind-existing"; readonly entityRef: string },
  ) => void;
  /** 規則で結んだ提案の結び先を、別の既存の項目へ選び直す（画面の反映。Native への保存は Api）。 */
  rebindProposal: (proposalId: string, entityRef: string) => void;
  reviseProposalFields: (
    proposalId: string,
    patch: BindCodexEntityPayloadPatch,
  ) => void;
  reviseRelationFields: (
    proposalId: string,
    patch: {
      directionality?: "directed" | "symmetric";
      forwardLabel?: string;
      inverseLabel?: string | null;
    },
  ) => void;
  /** Swap subject/object endpoints (and labels) for directed corrections. */
  swapRelationEndpoints: (proposalId: string) => void;
  reviseBaseDetailValue: (
    proposalId: string,
    value: ProjectedDetailValue,
  ) => void;
  bindBaseDetailDefinition: (
    proposalId: string,
    definitionRef: string,
    options?: { readonly rememberBinding?: boolean },
  ) => void;
  resolvePhaseBinding: (
    proposalId: string,
    resolution:
      | { readonly kind: "create-new"; readonly label?: string }
      | {
          readonly kind: "bind-existing";
          readonly phaseRef: string;
          readonly expectedVersion: number;
        },
  ) => void;
  bulkApproveSafe: () => number;
}

function replaceProposal(
  proposals: readonly CodexEntityReviewProposal[],
  proposalId: string,
  next: CodexEntityReviewProposal,
): CodexEntityReviewProposal[] {
  return proposals.map((proposal) =>
    proposal.proposalId === proposalId ? next : proposal,
  );
}

function replaceRelationProposal(
  proposals: readonly CodexRelationReviewProposal[],
  proposalId: string,
  next: CodexRelationReviewProposal,
): CodexRelationReviewProposal[] {
  return proposals.map((proposal) =>
    proposal.proposalId === proposalId ? next : proposal,
  );
}

function replaceBaseDetailProposal(
  proposals: readonly CodexBaseDetailReviewProposal[],
  proposalId: string,
  next: CodexBaseDetailReviewProposal,
): CodexBaseDetailReviewProposal[] {
  return proposals.map((proposal) =>
    proposal.proposalId === proposalId ? next : proposal,
  );
}

function replacePhaseProposal(
  proposals: readonly CodexPhaseReviewProposal[],
  proposalId: string,
  next: CodexPhaseReviewProposal,
): CodexPhaseReviewProposal[] {
  return proposals.map((proposal) =>
    proposal.proposalId === proposalId ? next : proposal,
  );
}

function recount(
  proposals: readonly CodexEntityReviewProposal[],
  relationProposals: readonly CodexRelationReviewProposal[],
  baseDetailProposals: readonly CodexBaseDetailReviewProposal[] = [],
  phaseProposals: readonly CodexPhaseReviewProposal[] = [],
): Pick<
  CodexStructureExtractionReviewProjection,
  | "entityCount"
  | "relationCount"
  | "baseDetailCount"
  | "phaseCount"
  | "unresolvedCount"
  | "approvedCount"
> {
  return {
    entityCount: proposals.length,
    relationCount: relationProposals.length,
    baseDetailCount: baseDetailProposals.length,
    phaseCount: phaseProposals.length,
    unresolvedCount:
      proposals.filter(
        (item) =>
          item.applicability === "blocked" ||
          item.proposal.payload.binding.kind === "unresolved",
      ).length +
      relationProposals.filter((item) => item.applicability === "blocked")
        .length +
      baseDetailProposals.filter(
        (item) => item.applicability === "blocked" || item.unbound,
      ).length +
      phaseProposals.filter(
        (item) =>
          item.applicability === "blocked" ||
          item.proposal.payload.binding.kind === "unresolved",
      ).length,
    approvedCount:
      proposals.filter(
        (item) =>
          item.applicability === "applicable" &&
          item.status === "approved" &&
          !item.application,
      ).length +
      relationProposals.filter(
        (item) =>
          item.applicability === "applicable" &&
          item.status === "approved" &&
          !item.application,
      ).length +
      baseDetailProposals.filter(
        (item) =>
          item.applicability === "applicable" &&
          item.status === "approved" &&
          !item.application,
      ).length +
      phaseProposals.filter(
        (item) =>
          item.applicability === "applicable" &&
          item.status === "approved" &&
          !item.application,
      ).length,
  };
}

function reevaluateRelationProposals(
  projection: Pick<
    CodexStructureExtractionReviewProjection,
    "projectId" | "catalog" | "existingRelations"
  >,
  entities: readonly CodexEntityReviewProposal[],
  relations: readonly CodexRelationReviewProposal[],
): readonly CodexRelationReviewProposal[] {
  return rematchCodexRelationProposals({
    entities,
    relations,
    projectId: projection.projectId,
    existingRelations: projection.existingRelations ?? [],
    catalog: projection.catalog,
  });
}

export const useCodexStructureExtractionStore =
  create<CodexStructureExtractionState>((set, get) => ({
    projection: null,
    selectedProposalId: null,
    selectedRelationProposalId: null,
    selectedBaseDetailProposalId: null,
    selectedPhaseProposalId: null,

    setProjection: (incoming) => {
      const projection = refreshEntityBindSafety(incoming);
      const entities = projection.proposals;
      const relationProposals = reevaluateRelationProposals(
        projection,
        entities,
        projection.relationProposals ?? [],
      );
      const baseDetailProposals = projection.baseDetailProposals ?? [];
      const phaseProposals = projection.phaseProposals ?? [];
      const withDefaults: CodexStructureExtractionReviewProjection = {
        ...projection,
        relationProposals,
        baseDetailProposals,
        phaseProposals,
        ...recount(
          entities,
          relationProposals,
          baseDetailProposals,
          phaseProposals,
        ),
      };
      const selected =
        withDefaults.proposals.find(
          (proposal) => proposal.proposalId === get().selectedProposalId,
        )?.proposalId ??
        withDefaults.proposals[0]?.proposalId ??
        null;
      const selectedRelation =
        withDefaults.relationProposals.find(
          (proposal) =>
            proposal.proposalId === get().selectedRelationProposalId,
        )?.proposalId ??
        withDefaults.relationProposals[0]?.proposalId ??
        null;
      const selectedBase =
        withDefaults.baseDetailProposals.find(
          (proposal) =>
            proposal.proposalId === get().selectedBaseDetailProposalId,
        )?.proposalId ??
        withDefaults.baseDetailProposals[0]?.proposalId ??
        null;
      const selectedPhase =
        withDefaults.phaseProposals.find(
          (proposal) => proposal.proposalId === get().selectedPhaseProposalId,
        )?.proposalId ??
        withDefaults.phaseProposals[0]?.proposalId ??
        null;
      set({
        projection: withDefaults,
        selectedProposalId: selected,
        selectedRelationProposalId: selectedRelation,
        selectedBaseDetailProposalId: selectedBase,
        selectedPhaseProposalId: selectedPhase,
      });
    },

    clearProjection: () => {
      set({
        projection: null,
        selectedProposalId: null,
        selectedRelationProposalId: null,
        selectedBaseDetailProposalId: null,
        selectedPhaseProposalId: null,
      });
    },

    clearIfScopeMismatch: (scope) => {
      const projection = get().projection;
      if (!projection) return;
      const mismatch =
        projection.projectId !== scope.projectId ||
        projection.workspacePath !== scope.workspacePath ||
        projection.openRevision !== scope.openRevision ||
        (scope.folderId !== undefined &&
          projection.folderId != null &&
          projection.folderId !== scope.folderId);
      if (mismatch) {
        set({
          projection: null,
          selectedProposalId: null,
          selectedRelationProposalId: null,
          selectedBaseDetailProposalId: null,
          selectedPhaseProposalId: null,
        });
      }
    },

    selectProposal: (proposalId) => {
      set({ selectedProposalId: proposalId });
    },

    selectRelationProposal: (proposalId) => {
      set({ selectedRelationProposalId: proposalId });
    },

    selectBaseDetailProposal: (proposalId) => {
      set({ selectedBaseDetailProposalId: proposalId });
    },

    selectPhaseProposal: (proposalId) => {
      set({ selectedPhaseProposalId: proposalId });
    },

    updateProposalStatus: (proposalId, status) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.proposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (
        !current ||
        current.applicability === "blocked" ||
        current.application
      )
        return;
      if (
        status === "approved" &&
        (current.proposal.payload.binding.kind === "unresolved" ||
          current.proposal.payload.typeResolution.status !== "resolved")
      ) {
        return;
      }
      const proposals = replaceProposal(projection.proposals, proposalId, {
        ...current,
        status,
        // 状態を変えたら、一括で通した印・承認前へ戻された印は外す（decide が必要なら付け直す）。
        ...(status !== current.status
          ? {
              bulkApprovedExactBind: false,
              staleBind: false,
              staleBindCause: undefined,
              carriedOver: false,
            }
          : {}),
      });
      const relationProposals = reevaluateRelationProposals(
        projection,
        proposals,
        projection.relationProposals,
      );
      set({
        projection: {
          ...projection,
          proposals,
          relationProposals,
          ...recount(
            proposals,
            relationProposals,
            projection.baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    updateRelationProposalStatus: (proposalId, status) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.relationProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (
        !current ||
        current.application ||
        current.applicability === "blocked" ||
        current.applicability === "already-satisfied"
      )
        return;
      if (
        status === "approved" &&
        !relationEndpointsReady(current, projection.proposals)
      ) {
        return;
      }
      const relationProposals = replaceRelationProposal(
        projection.relationProposals,
        proposalId,
        { ...current, status },
      );
      const rematchedRelations = reevaluateRelationProposals(
        projection,
        projection.proposals,
        relationProposals,
      );
      set({
        projection: {
          ...projection,
          relationProposals: rematchedRelations,
          ...recount(
            projection.proposals,
            rematchedRelations,
            projection.baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    resolveBinding: (proposalId, resolution) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.proposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (
        !current ||
        current.application ||
        current.proposal.payload.binding.kind !== "unresolved"
      ) {
        return;
      }
      // 変換は Api（Native に送る revision）と同じ関数に寄せる（片方だけ直すと画面と保存が
      // 食い違う。§4.2 の 2）。
      const nextProposal: BindCodexEntityProposal = {
        ...current.proposal,
        target:
          resolution.kind === "create-new"
            ? {
                kind: "new",
                logicalRef: current.proposal.payload.narrativeEntityId,
              }
            : { kind: "existing", entityRef: resolution.entityRef },
        payload: resolveBindCodexEntityPayload(current.proposal, resolution),
      };
      const typeResolved =
        nextProposal.payload.typeResolution.status === "resolved";
      const applicability =
        nextProposal.payload.binding.kind === "create-new" && !typeResolved
          ? ("blocked" as const)
          : ("applicable" as const);
      const proposals = replaceProposal(projection.proposals, proposalId, {
        ...current,
        proposal: nextProposal,
        applicability,
        blockedReason:
          applicability === "blocked" ? "Codex Type が未解決です" : undefined,
        revisionId: current.revisionId,
        status: "unreviewed",
        // 承認前へ戻すので、一括で通した印・承認前へ戻された印は持ち越さない。
        bulkApprovedExactBind: false,
        staleBind: false,
        staleBindCause: undefined,
        carriedOver: false,
        safety: buildCodexEntityProposalSafetyFlags({
          bindingKind: nextProposal.payload.binding.kind,
          identityRuleExclusionApplied: current.identityRuleExclusionApplied,
          typeStatus: nextProposal.payload.typeResolution.status,
          evidenceMethods: current.evidence.map((item) => item.method),
          hasExistingCandidates: false,
          hasProperNameMention: current.safety.explicitProperName,
          aliasesAllExplicit: current.safety.explicitAliasesOnly,
          hasRelationDeps: !current.safety.noRelationDeps,
        }),
      });
      const relationProposals = reevaluateRelationProposals(
        projection,
        proposals,
        projection.relationProposals,
      );
      set({
        projection: {
          ...refreshEntityBindSafety({
            ...projection,
            proposals,
            relationProposals,
          }),
          ...recount(
            proposals,
            relationProposals,
            projection.baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    rebindProposal: (proposalId, entityRef) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.proposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (!current || current.application) return;
      const payload = rebindBindCodexEntityPayload(
        current.proposal.payload,
        entityRef,
      );
      if (!payload) return;
      const nextProposal: BindCodexEntityProposal = {
        ...current.proposal,
        target: { kind: "existing", entityRef },
        payload,
      };
      const proposals = replaceProposal(projection.proposals, proposalId, {
        ...current,
        proposal: nextProposal,
        applicability: "applicable",
        blockedReason: undefined,
        revisionId: current.revisionId,
        status: "unreviewed",
        // 作者が選び直した版は、規則で結んだ版ではない。承認前へ戻すので、一括で通した印・
        // 承認前へ戻された印・引き継いだ印は持ち越さない。
        learnedRuleBound: false,
        learnedRuleChanged: false,
        identityRuleExcluded: false,
        learnedRuleConflict: false,
        bulkApprovedExactBind: false,
        staleBind: false,
        staleBindCause: undefined,
        carriedOver: false,
        safety: buildCodexEntityProposalSafetyFlags({
          bindingKind: "bind-existing",
          identityRuleExclusionApplied: current.identityRuleExclusionApplied,
          typeStatus: nextProposal.payload.typeResolution.status,
          evidenceMethods: current.evidence.map((item) => item.method),
          hasExistingCandidates: false,
          hasProperNameMention: current.safety.explicitProperName,
          aliasesAllExplicit: current.safety.explicitAliasesOnly,
          hasRelationDeps: !current.safety.noRelationDeps,
        }),
      });
      const relationProposals = reevaluateRelationProposals(
        projection,
        proposals,
        projection.relationProposals,
      );
      set({
        projection: {
          ...refreshEntityBindSafety({
            ...projection,
            proposals,
            relationProposals,
          }),
          ...recount(
            proposals,
            relationProposals,
            projection.baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    reviseProposalFields: (proposalId, patch) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.proposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (!current || current.application) return;
      // 変換は Api（Native に送る revision）と同じ関数に寄せる（§4.2 の 2）。
      const nextProposal: BindCodexEntityProposal = {
        ...current.proposal,
        payload: patchBindCodexEntityPayload(current.proposal.payload, patch),
      };
      const nextType = nextProposal.payload.typeResolution;
      const previousPayload = current.proposal.payload;
      const previousBinding = previousPayload.binding;
      const nextBinding = nextProposal.payload.binding;
      const sameExcludedPair =
        previousBinding.kind === "bind-existing" &&
        nextBinding.kind === "bind-existing" &&
        previousBinding.entityRef === nextBinding.entityRef &&
        previousPayload.canonicalName === nextProposal.payload.canonicalName;

      const typeResolved = nextType.status === "resolved";
      const applicability =
        nextProposal.payload.binding.kind === "unresolved" ||
        (nextProposal.payload.binding.kind === "create-new" && !typeResolved)
          ? ("blocked" as const)
          : ("applicable" as const);

      const proposals = replaceProposal(projection.proposals, proposalId, {
        ...current,
        proposal: nextProposal,
        displayTitle: nextProposal.payload.canonicalName,
        revisionId: current.revisionId,
        status: "unreviewed",
        bulkApprovedExactBind: false,
        staleBind: false,
        staleBindCause: undefined,
        carriedOver: false,
        identityRuleExcluded: sameExcludedPair
          ? current.identityRuleExcluded
          : false,
        applicability,
        blockedReason:
          applicability === "blocked"
            ? nextProposal.payload.binding.kind === "unresolved"
              ? current.blockedReason
              : "Codex Type が未解決です"
            : undefined,
        safety: buildCodexEntityProposalSafetyFlags({
          bindingKind: nextProposal.payload.binding.kind,
          identityRuleExclusionApplied: current.identityRuleExclusionApplied,
          typeStatus: nextType.status,
          evidenceMethods: current.evidence.map((item) => item.method),
          hasExistingCandidates:
            nextProposal.payload.binding.kind === "unresolved",
          hasProperNameMention: current.safety.explicitProperName,
          // 編集で渡された別名は確認済みとして payload に入る。渡されなかった別名は元の
          // 確認状態のままなので、固定の true にせず payload から作る。
          aliasesAllExplicit: nextProposal.payload.aliases.every(
            (alias) => alias.status === "explicit",
          ),
          hasRelationDeps: !current.safety.noRelationDeps,
        }),
      });
      const relationProposals = reevaluateRelationProposals(
        projection,
        proposals,
        projection.relationProposals,
      );
      set({
        projection: {
          ...refreshEntityBindSafety({
            ...projection,
            proposals,
            relationProposals,
          }),
          ...recount(
            proposals,
            relationProposals,
            projection.baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    reviseRelationFields: (proposalId, patch) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.relationProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (!current || current.application) return;
      const relation = current.proposal.payload.relation;
      const directionality = patch.directionality ?? relation.directionality;
      const forwardLabel =
        patch.forwardLabel !== undefined
          ? patch.forwardLabel.trim()
          : relation.forwardLabel;
      let inverseLabel =
        patch.inverseLabel !== undefined
          ? patch.inverseLabel === null
            ? null
            : patch.inverseLabel.trim() || null
          : relation.inverseLabel;
      if (directionality === "symmetric") {
        inverseLabel = forwardLabel;
      }
      if (!forwardLabel) return;

      const nextProposal: CreateCodexRelationProposal = {
        ...current.proposal,
        payload: {
          ...current.proposal.payload,
          relation: {
            ...relation,
            directionality,
            forwardLabel,
            inverseLabel,
          },
        },
      };
      const patched = replaceRelationProposal(
        projection.relationProposals,
        proposalId,
        {
          ...current,
          proposal: nextProposal,
          displayTitle: `${current.subjectLabel} → ${forwardLabel} → ${current.objectLabel}`,
          revisionId: current.revisionId,
          status: "unreviewed",
        },
      );
      const relationProposals = reevaluateRelationProposals(
        projection,
        projection.proposals,
        patched,
      );
      set({
        projection: {
          ...projection,
          relationProposals,
          ...recount(
            projection.proposals,
            relationProposals,
            projection.baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    updateBaseDetailProposalStatus: (proposalId, status) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.baseDetailProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (
        !current ||
        current.application ||
        current.applicability === "blocked"
      )
        return;
      if (
        status === "approved" &&
        (current.unbound ||
          !current.proposal.payload.definitionRef.trim() ||
          current.proposal.payload.value.kind === "clear")
      ) {
        return;
      }
      const baseDetailProposals = replaceBaseDetailProposal(
        projection.baseDetailProposals,
        proposalId,
        { ...current, status },
      );
      set({
        projection: {
          ...projection,
          baseDetailProposals,
          ...recount(
            projection.proposals,
            projection.relationProposals,
            baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    updatePhaseProposalStatus: (proposalId, status) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.phaseProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (
        !current ||
        current.application ||
        current.applicability === "blocked"
      )
        return;
      if (
        status === "approved" &&
        current.proposal.payload.binding.kind === "unresolved"
      ) {
        return;
      }
      const phaseProposals = replacePhaseProposal(
        projection.phaseProposals,
        proposalId,
        { ...current, status },
      );
      set({
        projection: {
          ...projection,
          phaseProposals,
          ...recount(
            projection.proposals,
            projection.relationProposals,
            projection.baseDetailProposals,
            phaseProposals,
          ),
        },
      });
    },

    reviseBaseDetailValue: (proposalId, value) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.baseDetailProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (!current || current.application) return;
      const nextProposal: SetCodexBaseDetailProposal = {
        ...current.proposal,
        payload: {
          ...current.proposal.payload,
          value,
        },
      };
      const safety = buildCodexBaseDetailProposalSafetyFlags({
        temporalEligibility: nextProposal.payload.temporalEligibility,
        existingValue: current.existingValue,
        evidenceMethods: current.evidence.map((item) => item.method),
        bound: !current.unbound && Boolean(nextProposal.payload.definitionRef),
        valueKind: value.kind,
      });
      const baseDetailProposals = replaceBaseDetailProposal(
        projection.baseDetailProposals,
        proposalId,
        {
          ...current,
          proposal: nextProposal,
          revisionId: crypto.randomUUID(),
          status: "unreviewed",
          safety,
          displayTitle: `${current.entityLabel} · ${current.facetKey}`,
        },
      );
      set({
        projection: {
          ...projection,
          baseDetailProposals,
          ...recount(
            projection.proposals,
            projection.relationProposals,
            baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    bindBaseDetailDefinition: (proposalId, definitionRef, options) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.baseDetailProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (!current || current.application) return;
      void options?.rememberBinding;
      const nextProposal: SetCodexBaseDetailProposal = {
        ...current.proposal,
        payload: {
          ...current.proposal.payload,
          definitionRef,
        },
      };
      const safety = buildCodexBaseDetailProposalSafetyFlags({
        temporalEligibility: nextProposal.payload.temporalEligibility,
        existingValue: current.existingValue,
        evidenceMethods: current.evidence.map((item) => item.method),
        bound: Boolean(definitionRef.trim()),
        valueKind: nextProposal.payload.value.kind,
      });
      const baseDetailProposals = replaceBaseDetailProposal(
        projection.baseDetailProposals,
        proposalId,
        {
          ...current,
          proposal: nextProposal,
          unbound: !definitionRef.trim(),
          applicability: definitionRef.trim()
            ? ("applicable" as const)
            : ("blocked" as const),
          blockedReason: definitionRef.trim()
            ? undefined
            : "Detail 定義が未割当です",
          revisionId: crypto.randomUUID(),
          status: "unreviewed",
          safety,
        },
      );
      set({
        projection: {
          ...projection,
          baseDetailProposals,
          ...recount(
            projection.proposals,
            projection.relationProposals,
            baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    resolvePhaseBinding: (proposalId, resolution) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.phaseProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (
        !current ||
        current.application ||
        current.proposal.payload.binding.kind !== "unresolved"
      ) {
        return;
      }
      const payload = current.proposal.payload;
      const nextProposal: BindCodexPhaseProposal =
        resolution.kind === "create-new"
          ? {
              ...current.proposal,
              target: {
                kind: "new",
                logicalRef: `phase:${payload.narrativeEntityId}:${payload.anchorDocumentRef}`,
              },
              payload: {
                ...payload,
                binding: {
                  kind: "create-new",
                  phase: {
                    label:
                      resolution.label?.trim() ||
                      payload.labelSuggestion?.trim() ||
                      `Phase @ ${payload.anchorDocumentRef}`,
                    anchorDocumentRef: payload.anchorDocumentRef,
                  },
                },
              },
            }
          : {
              ...current.proposal,
              target: {
                kind: "existing",
                phaseRef: resolution.phaseRef,
              },
              payload: {
                ...payload,
                binding: {
                  kind: "bind-existing",
                  phaseRef: resolution.phaseRef,
                  expectedVersion: resolution.expectedVersion,
                },
              },
            };
      const hasClearWrite = nextProposal.payload.detailOverrides.some(
        (item) => item.write.kind === "clear",
      );
      const safety = buildCodexPhaseProposalSafetyFlags({
        summaryOverrideKind: nextProposal.payload.summaryOverride.kind,
        bindingKind: nextProposal.payload.binding.kind,
        hasConflict: false,
        bound: true,
        hasClearWrite,
      });
      const phaseProposals = replacePhaseProposal(
        projection.phaseProposals,
        proposalId,
        {
          ...current,
          proposal: nextProposal,
          applicability: "applicable",
          blockedReason: undefined,
          revisionId: crypto.randomUUID(),
          status: "unreviewed",
          safety,
          existingPhaseCandidates: [],
        },
      );
      set({
        projection: {
          ...projection,
          phaseProposals,
          ...recount(
            projection.proposals,
            projection.relationProposals,
            projection.baseDetailProposals,
            phaseProposals,
          ),
        },
      });
    },

    swapRelationEndpoints: (proposalId) => {
      const projection = get().projection;
      if (!projection) return;
      const current = projection.relationProposals.find(
        (proposal) => proposal.proposalId === proposalId,
      );
      if (!current || current.application) return;
      const payload = current.proposal.payload;
      const nextProposal: CreateCodexRelationProposal = {
        ...current.proposal,
        payload: {
          ...payload,
          subjectEntityId: payload.objectEntityId,
          objectEntityId: payload.subjectEntityId,
        },
      };
      const subjectLabel = current.objectLabel;
      const objectLabel = current.subjectLabel;
      const patched = replaceRelationProposal(
        projection.relationProposals,
        proposalId,
        {
          ...current,
          proposal: nextProposal,
          subjectLabel,
          objectLabel,
          displayTitle: `${subjectLabel} → ${payload.relation.forwardLabel} → ${objectLabel}`,
          revisionId: current.revisionId,
          status: "unreviewed",
        },
      );
      const relationProposals = reevaluateRelationProposals(
        projection,
        projection.proposals,
        patched,
      );
      set({
        projection: {
          ...projection,
          relationProposals,
          ...recount(
            projection.proposals,
            relationProposals,
            projection.baseDetailProposals,
            projection.phaseProposals,
          ),
        },
      });
    },

    /**
     * Local-only status flip for unit tests / selection criteria.
     * Product UI must call bulkApproveSafeCodexStructureProposals() so Native
     * revision + decision are persisted before Apply.
     */
    bulkApproveSafe: () => {
      const projection = get().projection;
      if (!projection) return 0;
      let approved = 0;
      const proposals = projection.proposals.map((proposal) => {
        if (
          proposal.applicability !== "applicable" ||
          proposal.status !== "unreviewed" ||
          isLearnedRuleChangeBlocked(proposal) ||
          // 完全一致の結び付けは、今の Codex での再検査と Native の revision・decision・op の固定を
          // 通る bulkApproveSafeCodexStructureProposals だけが承認する（ここでは対象にしない）。
          !isSafeCreateNewForCodexEntityBulkApprove(proposal.safety)
        ) {
          return proposal;
        }
        approved += 1;
        return { ...proposal, status: "approved" as const };
      });
      // Relation bulk approve intentionally disabled (spec §22).
      const baseDetailProposals = projection.baseDetailProposals.map(
        (proposal) => {
          if (
            proposal.applicability !== "applicable" ||
            proposal.status !== "unreviewed" ||
            proposal.application ||
            !isSafeForCodexBaseDetailBulkApprove(proposal.safety)
          ) {
            return proposal;
          }
          approved += 1;
          return { ...proposal, status: "approved" as const };
        },
      );
      const phaseProposals = projection.phaseProposals.map((proposal) => {
        if (
          proposal.applicability !== "applicable" ||
          proposal.status !== "unreviewed" ||
          proposal.application ||
          !isSafeForCodexPhaseBulkApprove(proposal.safety)
        ) {
          return proposal;
        }
        approved += 1;
        return { ...proposal, status: "approved" as const };
      });
      set({
        projection: {
          ...projection,
          proposals,
          baseDetailProposals,
          phaseProposals,
          ...recount(
            proposals,
            projection.relationProposals,
            baseDetailProposals,
            phaseProposals,
          ),
        },
      });
      return approved;
    },
  }));

export function emptyCodexTaskCounts(): NarrativeExtractionTaskCounts {
  return { ...EMPTY_TASK_COUNTS };
}

/** Test helper: wipe structure-extraction review state. */
export function resetCodexStructureExtractionStoreForTests(): void {
  useCodexStructureExtractionStore.setState({
    projection: null,
    selectedProposalId: null,
    selectedRelationProposalId: null,
    selectedBaseDetailProposalId: null,
    selectedPhaseProposalId: null,
  });
}
