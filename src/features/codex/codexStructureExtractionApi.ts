import type { CodexEntityHypothesis } from "@/features/narrative-extraction/ir/inferences/codexEntityHypothesis";
import type { EntityMentionForm } from "@/features/narrative-extraction/ir/observations/entityIdentity";
import {
  createCodexRelationProposalFromHypothesis,
  CODEX_RELATION_CREATE_PROPOSAL_KIND,
  type CreateCodexRelationProposal,
  type CreateCodexRelationProposalPayload,
} from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import type { CodexRelationHypothesis } from "@/features/narrative-extraction/ir/inferences/codexRelationHypothesis";
import type { PhaseBoundaryHypothesis } from "@/features/narrative-extraction/ir/inferences/phaseBoundary";
import type { DetailProjectionHypothesis } from "@/features/narrative-extraction/ir/inferences/detailProjection";
import {
  CODEX_ENTITY_BIND_PROPOSAL_KIND,
  createNewBindCodexEntityProposal,
  bindExistingCodexEntityProposal,
  unresolvedBindCodexEntityProposal,
  type BindCodexEntityPayload,
  type BindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import {
  CODEX_PHASE_BIND_PROPOSAL_KIND,
  type BindCodexPhasePayload,
} from "@/features/narrative-extraction/proposals/bindCodexPhaseProposal";
import {
  CODEX_BASE_DETAIL_SET_PROPOSAL_KIND,
  type SetCodexBaseDetailPayload,
} from "@/features/narrative-extraction/proposals/setCodexBaseDetailProposal";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import type {
  CanonicalRange,
  NarrativeCorpusSnapshot,
  NarrativeSourceView,
  Sha256Digest,
} from "@/features/narrative-extraction/source/types";
import {
  planExtractionWindows,
  type WindowPlan,
} from "@/features/chronicle/extraction/windowPlanner";
import {
  buildInlineJsonArtifact,
  hydrateInlineArtifactsFromNative,
  loadInlineJsonArtifact,
  rememberInlineJsonArtifact,
  type NarrativeArtifactCacheScope,
} from "@/application/narrative-extraction/artifactRepository";
import {
  CodexCommitScopeChangedError,
  compilePhaseAndDetailOpsAfterEntities,
  prepareAndApplyCodexCommit,
} from "@/application/narrative-extraction/codexCommitCoordinator";
import { isCurrentReviewWorkspace } from "./reviewWorkspace";
import {
  getEntityReviewGeneration,
  useEntityDecisions,
  waitForEntitySaves,
} from "./entityReviewEdits";
import { buildProjectNarrativeSnapshot } from "@/application/narrative-extraction/projectSnapshotAdapter";
import {
  appendDecision,
  appendHumanDecision,
  appendRevision,
  buildSnapshotSourceBasis,
  buildNativeReconciliationEnvelope,
  reviseAndDecideAsHuman,
  saveProposalSet,
} from "@/application/narrative-extraction/proposalRepository";
import {
  cancelRun,
  createRun,
  getRun,
  listResumableRuns,
} from "@/application/narrative-extraction/runRepository";
import {
  captureWorkspaceWriteScope,
  isCurrentMutationAuthority,
  runAuthoritativeMutation,
} from "@/features/concurrency/mutationAuthority";
import {
  narrativeExtractionClaimTask,
  captureNarrativeExtractionWorkspaceBinding,
  narrativeExtractionCodexCarryoverSource,
  narrativeExtractionFailTask,
  narrativeExtractionFinishTask,
  type ClaimTaskResult,
  type ReviewBundleProposal,
} from "@/application/narrative-extraction/nativeApi";
import { captureCodexCatalogRevision } from "./codexCatalogRevision";
import type { NarrativeProposalStatus } from "@/features/narrative-extraction/runtime/types";
import { sha256Digest } from "@/features/narrative-extraction/source/digest";
import { parseAliases } from "./codexMatcher";
import { BUILTIN_CODEX_TYPES, listCodexContextMetadata } from "./api";
import {
  runEntityCandidatePrepass,
  type EntityCandidateOccurrence,
} from "./extraction/entityCandidatePrepass";
import type { ExistingEntityCatalogRecord } from "./extraction/existingEntityMatcher";
import type { KnowledgeTypeCatalogRecord } from "./extraction/entityResolver";
import { planBindCodexEntityProposals } from "./extraction/proposalPlanner";
import { planPhaseAndDetailProposals } from "./extraction/phaseProposalPlanner";
import {
  BLOCKED_REASON_DETAIL_UNMAPPED,
  BLOCKED_REASON_EVIDENCE_UNRESOLVED,
  BLOCKED_REASON_RELATION_EXISTS,
} from "./extraction/blockedReasons";
import {
  compileBindExistingCodexEntityOperation,
  compileCreateCodexEntryOperation,
  compileCreateCodexRelationOperation,
  compilePatchCodexEntryOperation,
  emptyCommitMap,
  registerCreatedBinding,
  registerExistingBinding,
  type CodexDomainOperationV1,
  type CommitMap,
} from "./extraction/compiler";
import type { PhaseDetailWrite } from "./details/semanticBindingTypes";
import {
  buildCodexBaseDetailProposalSafetyFlags,
  buildCodexEntityProposalSafetyFlags,
  buildCodexPhaseProposalSafetyFlags,
  emptyCodexTaskCounts,
  isSafeExistingExactBindForCodexEntityBulkApprove,
  isSafeForCodexEntityBulkApprove,
  useCodexStructureExtractionStore,
  type CodexCompiledDomainOperation,
  type CodexBaseDetailReviewProposal,
  type CodexDetailValueDelta,
  type CodexEntityReviewProposal,
  type CodexPhaseReviewProposal,
  type CodexRelationReviewProposal,
  type CodexReviewEvidenceQuote,
  type CodexStructureCatalogSnapshot,
  type CodexStructureExtractionCoverage,
  type CodexStructureExtractionReviewProjection,
  type CodexStructureCarryoverNotice,
  type CodexStructureFoldedDismissedSurface,
  type CodexStructureSkippedRelationalTerm,
  type StartCodexStructureExtractionRequest,
} from "./codexStructureExtractionStore";
import { relationalTermKind } from "./extraction/relationalTerms";
import { loadDismissedCandidateKeys } from "./codexCandidateDismissals";
import { candidateKey } from "./codexCandidates";
import {
  applyIdentityCorrectionExtraction,
  resolveIdentityCorrectionSurfaces,
} from "./identityCorrectionApi";
import {
  carryOverCodexJudgments,
  markCarriedOverProposals,
} from "./codexStructureCarryover";
import {
  catalogRefForEntry,
  bindPayloadToRuleEntry,
  isBoundToRef,
  MAX_RULE_REVISIONS_PER_ITEM,
  summarizeRuleOutcome,
} from "./extraction/identityCorrectionBinding";
import {
  splitIdentityCorrectionSeedGroups,
  type IdentityCorrectionSeedBinding,
} from "./extraction/identityCorrectionSceneGroups";
import { matchIdentityCorrectionSurface } from "./extraction/identityCorrectionSurfaceMatch";
import {
  BUILTIN_CODEX_RELATION_VOCABULARY,
  buildCodexRelationSemanticKey,
  normalizeRelationLabel,
} from "./extraction/relationVocabulary";
import {
  buildCodexReviewRevisionEnvelope,
  parseCodexReviewRevisionEnvelope,
} from "./extraction/reviewRevisionEnvelope";
import {
  rematchCodexRelationProposals,
  relationEndpointsReady,
} from "./extraction/relationApplicability";
import {
  BLOCKED_REASON_IDENTITY_RULE_EXCLUDED,
  BLOCKED_REASON_LEARNED_RULE_CHANGED,
  BLOCKED_REASON_RELATION_DUPLICATE,
  BLOCKED_REASON_RELATION_SELF,
  CodexIdentityRuleExcludedError,
} from "./extraction/blockedReasons";
import { isLearnedRuleChangeBlocked } from "./extraction/learnedRuleChange";
import {
  BULK_EXACT_BIND_DECISION_SOURCE,
  entitiesWithDependents,
  STALE_BIND_DECISION_REASON,
  recheckExactBindAgainstEntries,
  refreshEntityBindSafety,
  type CurrentCodexEntryRecord,
  type ExactBindDecline,
} from "./extraction/entityBulkSafety";
import {
  matchExistingCodexRelation,
  type ExistingRelationCatalogRecord,
} from "./extraction/existingRelationMatcher";
import {
  patchBindCodexEntityPayload,
  patchCreateCodexRelationPayload,
  rebindBindCodexEntityPayload,
  resolveBindCodexEntityPayload,
  swapCreateCodexRelationEndpoints,
  type BindCodexEntityPayloadPatch,
} from "./extraction/reviewEditPayload";
import {
  evaluateSurfaceAlias,
  hasOtherPatchOnSameEntry,
  hasSurfaceAlias,
  type SurfaceAliasDecline,
  type SurfaceAliasRecord,
  type SurfaceAliasVerdict,
} from "./extraction/surfaceAlias";
import { formatProjectedDetailValue } from "./extraction-ui/BaseDetailProposalCard";
import type { ProjectedDetailValue } from "@/features/codex/details/semanticBindingTypes";
import type { ExistingPhaseCatalogRecord } from "./extraction/existingPhaseMatcher";

const CODEX_STRUCTURE_LEASE_OWNER = "codex-structure-extract";
const CODEX_STRUCTURE_TASK_KIND = "codex.entity.resolve";

/**
 * Rebuild Relation dependency edges from ProposalSet summaryJson.
 * Dependencies are stored here (not in revision payloads) so approve revisions
 * cannot erase the gate graph.
 */
export function relationDependenciesFromSummaryJson(
  summaryJson: unknown,
): ReadonlyMap<
  string,
  readonly { readonly kind: string; readonly proposalId: string }[]
> {
  if (!summaryJson || typeof summaryJson !== "object") {
    return new Map();
  }
  const raw = (summaryJson as Record<string, unknown>).relationDependencies;
  if (!raw || typeof raw !== "object") {
    return new Map();
  }
  const out = new Map<
    string,
    readonly { readonly kind: string; readonly proposalId: string }[]
  >();
  for (const [proposalId, value] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (!Array.isArray(value)) continue;
    const deps = value.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const record = item as Record<string, unknown>;
      if (
        typeof record.proposalId !== "string" ||
        typeof record.kind !== "string"
      ) {
        return [];
      }
      return [
        {
          kind: record.kind,
          proposalId: record.proposalId,
        },
      ];
    });
    out.set(proposalId, deps);
  }
  return out;
}

export type { StartCodexStructureExtractionRequest };

export const CODEX_STRUCTURE_EXTRACT_SURFACE_PATH =
  "codex/structure-extract" as const;
export const CODEX_STRUCTURE_PROPOSAL_SET_KIND =
  "codex.structure.extract.review@1" as const;
/** Durable Evidence (+ labels) for cold-start restore (finish_task artifact). */
export const CODEX_STRUCTURE_REVIEW_ARTIFACT_KIND =
  "codex.structure.review-projection@1" as const;

interface CodexStructureReviewArtifactPayload {
  readonly proposalSetId?: string;
  readonly evidenceByProposalId?: Readonly<
    Record<string, readonly CodexReviewEvidenceQuote[]>
  >;
  readonly relationLabelsByProposalId?: Readonly<
    Record<
      string,
      { readonly subjectLabel: string; readonly objectLabel: string }
    >
  >;
  /**
   * Display/review metadata that is not part of a Native proposal revision.
   * Native proposal rows remain authoritative for status/revision/payload.
   */
  readonly baseDetailProposals?: readonly CodexBaseDetailReviewProposal[];
  readonly phaseProposals?: readonly CodexPhaseReviewProposal[];
  /** 前の解析の判断の引き継ぎの件数と印（本文や名前は入れない）。 */
  readonly carryover?: CodexStructureCarryoverNotice;
}

export interface CodexStructureExtractionHeuristicSeed {
  readonly surface: string;
  readonly form?: EntityMentionForm;
  readonly coarseClass?: CodexEntityHypothesis["payload"]["coarseClass"];
  readonly typeRef?: string;
  readonly existingRef?: string;
  readonly existingCandidates?: readonly {
    readonly ref: string;
    readonly score: number;
    readonly methods: readonly (
      | "exact-name"
      | "exact-alias"
      | "explicit-identity"
      | "honorific-strip"
      | "prefix"
      | "substring"
      | "embedding"
    )[];
  }[];
  readonly aliases?: readonly {
    readonly surface: string;
    readonly status:
      | "explicit"
      | "coreference-only"
      | "user-confirmation-required";
  }[];
  readonly summarySuggestion?: string | null;
  /** Unit-test only: real evidence quotes (never invent exact). */
  readonly evidence?: readonly CodexReviewEvidenceQuote[];
}

export interface CodexStructureExtractionRelationSeed {
  readonly subjectEntityId: string;
  readonly objectEntityId: string;
  readonly predicate: string;
  readonly forwardLabel: string;
  readonly inverseLabel?: string | null;
  readonly directionality?: "directed" | "symmetric";
  readonly validity?: "timeless" | "current";
  readonly subjectLabel?: string;
  readonly objectLabel?: string;
  readonly dependencyProposalIds?: readonly string[];
  readonly quote?: string;
  readonly documentRef?: string;
  readonly anchorId?: string;
  /** Aggregated Evidence quotes when the same Relation appears in multiple anchors. */
  readonly evidenceQuotes?: readonly {
    readonly quote: string;
    readonly documentRef: string;
    readonly anchorId: string;
    readonly sceneId?: string;
    readonly sceneTitle?: string;
  }[];
}

const MAX_DERIVED_RELATION_SEEDS = 20;
const MAX_RELATION_QUOTE_CHARS = 240;
const RELATION_ASSERTING_COPULA =
  /^(?:だ|である|であり|だった|です|でした|であります)/u;

type CoMentionEntity = {
  readonly surface: string;
  readonly narrativeEntityId: string;
  readonly proposalId: string;
};

/**
 * Resolve directed subject/object from conservative Japanese patterns.
 * 有向の関係は「object（to）は subject（from）の〈表の名前〉」「subject は object の〈裏の名前〉」と読む。
 * Requires a relation-asserting copula after the label so action/case particles
 * like 「父を殺した」「師匠に会った」 do not become Relations.
 */
function resolveDirectedEndpoints(
  quote: string,
  left: CoMentionEntity,
  right: CoMentionEntity,
  label: string,
): { subject: CoMentionEntity; object: CoMentionEntity } | null {
  const tryOrder = (
    subject: CoMentionEntity,
    object: CoMentionEntity,
  ): boolean => {
    // 「ベルカはライカの父だ」
    const forward = `${subject.surface}は${object.surface}の${label}`;
    const forwardIndex = quote.indexOf(forward);
    if (forwardIndex >= 0) {
      const after = quote.slice(forwardIndex + forward.length);
      return RELATION_ASSERTING_COPULA.test(after);
    }
    // 「ライカの父はベルカだ」 / 「ライカの父はベルカ」
    const inverted = `${object.surface}の${label}は${subject.surface}`;
    const invertedIndex = quote.indexOf(inverted);
    if (invertedIndex >= 0) {
      const after = quote.slice(invertedIndex + inverted.length);
      return (
        after.length === 0 ||
        RELATION_ASSERTING_COPULA.test(after) ||
        /^[。．!！?？]/u.test(after)
      );
    }
    return false;
  };

  if (tryOrder(left, right)) return { subject: right, object: left };
  if (tryOrder(right, left)) return { subject: left, object: right };
  return null;
}

/**
 * Resolve symmetric pair from conservative Japanese asserting patterns.
 * Rejects case-particle / object uses: 「敵を倒した」「家族を守った」「友人を助けた」.
 */
function resolveSymmetricEndpoints(
  quote: string,
  left: CoMentionEntity,
  right: CoMentionEntity,
  label: string,
): { subject: CoMentionEntity; object: CoMentionEntity } | null {
  const tryPair = (
    a: CoMentionEntity,
    b: CoMentionEntity,
  ): { subject: CoMentionEntity; object: CoMentionEntity } | null => {
    // 「AとBは友人だ」 / 「AとBは友人である」 / 「AとBは恋人だった」
    const both = `${a.surface}と${b.surface}は${label}`;
    const bothIndex = quote.indexOf(both);
    if (bothIndex >= 0) {
      const after = quote.slice(bothIndex + both.length);
      if (
        RELATION_ASSERTING_COPULA.test(after) ||
        after.length === 0 ||
        /^[。．!！?？]/u.test(after)
      ) {
        return a.narrativeEntityId <= b.narrativeEntityId
          ? { subject: a, object: b }
          : { subject: b, object: a };
      }
    }
    // 「AはBの友人だ」
    const of = `${a.surface}は${b.surface}の${label}`;
    const ofIndex = quote.indexOf(of);
    if (ofIndex >= 0) {
      const after = quote.slice(ofIndex + of.length);
      if (
        RELATION_ASSERTING_COPULA.test(after) ||
        after.length === 0 ||
        /^[。．!！?？]/u.test(after)
      ) {
        return a.narrativeEntityId <= b.narrativeEntityId
          ? { subject: a, object: b }
          : { subject: b, object: a };
      }
    }
    return null;
  };

  return tryPair(left, right) ?? tryPair(right, left);
}

/**
 * Relation co-mention window from a prepass occurrence.
 * Entity Evidence quotes stay surface-only; Relation seeding needs the
 * surrounding sentence/context so subject+object+label can co-occur.
 */
export function buildRelationCoMentionQuote(occurrence: {
  readonly quote: string;
  readonly context: { readonly prefix: string; readonly suffix: string };
}): string {
  return `${occurrence.context.prefix}${occurrence.quote}${occurrence.context.suffix}`;
}

/** Document-global UTF-16 range covering prefix + surface + suffix. */
export function buildRelationCoMentionRange(occurrence: {
  readonly canonicalRange: CanonicalRange;
  readonly context: { readonly prefix: string; readonly suffix: string };
}): CanonicalRange {
  return {
    start: Math.max(
      0,
      occurrence.canonicalRange.start - occurrence.context.prefix.length,
    ),
    end: occurrence.canonicalRange.end + occurrence.context.suffix.length,
  };
}

/** Build Relation-only Evidence rows from Native prepass occurrences. */
export function buildRelationEvidenceFromOccurrences(
  occurrences: readonly EntityCandidateOccurrence[],
  documentTexts?: ReadonlyMap<string, string>,
  documentScenes?: ReadonlyMap<
    string,
    { readonly sceneId: string; readonly sceneTitle: string }
  >,
): CodexReviewEvidenceQuote[] {
  return occurrences.map((occurrence) => {
    const range = buildRelationCoMentionRange(occurrence);
    const documentText = documentTexts?.get(occurrence.documentRef);
    const quote =
      documentText &&
      range.end <= documentText.length &&
      range.start < range.end
        ? documentText.slice(range.start, range.end)
        : buildRelationCoMentionQuote(occurrence);
    return {
      anchorId: occurrence.evidence.id,
      quote,
      documentRef: occurrence.documentRef,
      ...documentScenes?.get(occurrence.documentRef),
      method: "exact-with-context" as const,
      blocked: false,
      canonicalRange: range,
    };
  });
}

function rangesOverlap(left: CanonicalRange, right: CanonicalRange): boolean {
  return left.start < right.end && right.start < left.end;
}

/** Minimal span that still contains every required surface (capped). */
function quoteSpanCovering(
  quote: string,
  parts: readonly string[],
): string | null {
  let start = quote.length;
  let end = 0;
  for (const part of parts) {
    const index = quote.indexOf(part);
    if (index < 0) return null;
    start = Math.min(start, index);
    end = Math.max(end, index + part.length);
  }
  if (end <= start) return null;
  const span = quote.slice(start, end);
  if (span.length <= MAX_RELATION_QUOTE_CHARS) return span;
  // Prefer a window that still contains all parts when possible.
  for (let windowStart = start; windowStart < end; windowStart += 1) {
    const windowEnd = windowStart + MAX_RELATION_QUOTE_CHARS;
    if (windowEnd > quote.length) break;
    const window = quote.slice(windowStart, windowEnd);
    if (parts.every((part) => window.includes(part))) return window;
  }
  return null;
}

/**
 * Conservative co-mention relation seeds: both entity surfaces and a builtin
 * vocabulary label must appear in the *same* Evidence window. Windows merge by
 * overlapping canonical ranges (or identical quote text as a fallback).
 */
export function deriveRelationSeedsFromCoMentions(input: {
  readonly proposals: readonly {
    readonly proposalId: string;
    readonly displayTitle: string;
    readonly narrativeEntityId: string;
    readonly evidence: readonly CodexReviewEvidenceQuote[];
  }[];
  readonly vocabulary?: typeof BUILTIN_CODEX_RELATION_VOCABULARY;
  readonly maxSeeds?: number;
  /** Optional document texts for rebuilding quotes from merged ranges. */
  readonly documentTexts?: ReadonlyMap<string, string>;
}): CodexStructureExtractionRelationSeed[] {
  const vocabulary = input.vocabulary ?? BUILTIN_CODEX_RELATION_VOCABULARY;
  const maxSeeds = input.maxSeeds ?? MAX_DERIVED_RELATION_SEEDS;
  const documentTexts = input.documentTexts;

  type Mention = {
    readonly documentRef: string;
    readonly sceneId?: string;
    readonly sceneTitle?: string;
    readonly anchorId: string;
    readonly quote: string;
    readonly range: CanonicalRange | null;
    readonly entity: CoMentionEntity;
  };

  type AnchorWindow = {
    documentRef: string;
    sceneId?: string;
    sceneTitle?: string;
    anchorId: string;
    quote: string;
    range: CanonicalRange | null;
    entities: CoMentionEntity[];
  };

  const mentions: Mention[] = [];
  for (const proposal of input.proposals) {
    for (const row of proposal.evidence) {
      if (!row.documentRef || row.blocked || !row.quote) continue;
      if (!row.quote.includes(proposal.displayTitle)) continue;
      mentions.push({
        documentRef: row.documentRef,
        sceneId: row.sceneId,
        sceneTitle: row.sceneTitle,
        anchorId: row.anchorId,
        quote: row.quote,
        range: row.canonicalRange ?? null,
        entity: {
          surface: proposal.displayTitle,
          narrativeEntityId: proposal.narrativeEntityId,
          proposalId: proposal.proposalId,
        },
      });
    }
  }

  const windows: AnchorWindow[] = [];
  for (const mention of mentions) {
    let mergedInto: AnchorWindow | null = null;
    for (const window of windows) {
      if (window.documentRef !== mention.documentRef) continue;
      const canMergeByRange =
        window.range !== null &&
        mention.range !== null &&
        rangesOverlap(window.range, mention.range);
      const canMergeByQuote =
        window.range === null &&
        mention.range === null &&
        window.quote === mention.quote;
      if (!canMergeByRange && !canMergeByQuote) continue;
      mergedInto = window;
      break;
    }

    if (!mergedInto) {
      windows.push({
        documentRef: mention.documentRef,
        sceneId: mention.sceneId,
        sceneTitle: mention.sceneTitle,
        anchorId: mention.anchorId,
        quote: mention.quote,
        range: mention.range,
        entities: [mention.entity],
      });
      continue;
    }

    if (
      !mergedInto.entities.some(
        (entity) =>
          entity.narrativeEntityId === mention.entity.narrativeEntityId,
      )
    ) {
      mergedInto.entities.push(mention.entity);
    }
    if (mergedInto.range && mention.range) {
      mergedInto.range = {
        start: Math.min(mergedInto.range.start, mention.range.start),
        end: Math.max(mergedInto.range.end, mention.range.end),
      };
      const documentText = documentTexts?.get(mergedInto.documentRef);
      if (
        documentText &&
        mergedInto.range.end <= documentText.length &&
        mergedInto.range.start < mergedInto.range.end
      ) {
        mergedInto.quote = documentText.slice(
          mergedInto.range.start,
          mergedInto.range.end,
        );
      } else if (
        mention.quote.length > mergedInto.quote.length &&
        mention.quote.includes(mergedInto.entities[0]?.surface ?? "")
      ) {
        // Prefer the longer overlapping context when document text is unavailable.
        mergedInto.quote = mention.quote;
      }
    }
  }

  const seeds: CodexStructureExtractionRelationSeed[] = [];
  const seedByKey = new Map<string, CodexStructureExtractionRelationSeed>();

  for (const window of windows) {
    if (window.entities.length < 2) continue;
    for (let i = 0; i < window.entities.length; i += 1) {
      for (let j = i + 1; j < window.entities.length; j += 1) {
        const left = window.entities[i]!;
        const right = window.entities[j]!;
        if (
          !window.quote.includes(left.surface) ||
          !window.quote.includes(right.surface)
        ) {
          continue;
        }
        for (const vocab of vocabulary) {
          const label = normalizeRelationLabel(vocab.forwardLabel);
          if (!label || !window.quote.includes(label)) continue;

          const resolved =
            vocab.directionality === "directed"
              ? resolveDirectedEndpoints(window.quote, left, right, label)
              : resolveSymmetricEndpoints(window.quote, left, right, label);
          if (!resolved) continue;
          const { subject, object } = resolved;

          const quote = quoteSpanCovering(window.quote, [
            subject.surface,
            object.surface,
            label,
          ]);
          if (!quote) continue;

          // Semantic Relation key — Evidence anchors aggregate into one proposal.
          const key =
            vocab.directionality === "symmetric"
              ? [
                  subject.narrativeEntityId < object.narrativeEntityId
                    ? subject.narrativeEntityId
                    : object.narrativeEntityId,
                  subject.narrativeEntityId < object.narrativeEntityId
                    ? object.narrativeEntityId
                    : subject.narrativeEntityId,
                  vocab.relationType,
                  label,
                ].join("\0")
              : [
                  subject.narrativeEntityId,
                  object.narrativeEntityId,
                  vocab.relationType,
                  label,
                  normalizeRelationLabel(vocab.inverseLabel ?? ""),
                ].join("\0");

          const evidenceRow = {
            quote,
            documentRef: window.documentRef,
            ...(window.sceneId && window.sceneTitle
              ? {
                  sceneId: window.sceneId,
                  sceneTitle: window.sceneTitle,
                }
              : {}),
            anchorId: window.anchorId,
          };
          const existing = seedByKey.get(key);
          if (existing) {
            const evidenceQuotes = [
              ...(existing.evidenceQuotes ?? []),
              evidenceRow,
            ];
            const next: CodexStructureExtractionRelationSeed = {
              ...existing,
              evidenceQuotes,
              quote: existing.quote ?? quote,
              documentRef: existing.documentRef ?? window.documentRef,
              anchorId: existing.anchorId ?? window.anchorId,
            };
            seedByKey.set(key, next);
            const index = seeds.findIndex((seed) => seed === existing);
            if (index >= 0) seeds[index] = next;
            continue;
          }

          const seed: CodexStructureExtractionRelationSeed = {
            subjectEntityId: subject.narrativeEntityId,
            objectEntityId: object.narrativeEntityId,
            predicate: vocab.relationType,
            forwardLabel: vocab.forwardLabel,
            inverseLabel: vocab.inverseLabel,
            directionality: vocab.directionality,
            validity: "current",
            subjectLabel: subject.surface,
            objectLabel: object.surface,
            dependencyProposalIds: [subject.proposalId, object.proposalId],
            quote,
            documentRef: window.documentRef,
            anchorId: window.anchorId,
            evidenceQuotes: [evidenceRow],
          };
          seedByKey.set(key, seed);
          seeds.push(seed);
          if (seeds.length >= maxSeeds) return seeds;
        }
      }
    }
  }
  return seeds;
}

function codexCatalogVersionVector(
  catalog: CodexStructureCatalogSnapshot,
  relations: readonly ExistingRelationCatalogRecord[],
): {
  readonly entries: readonly {
    readonly sourceKey: string;
    readonly version: number;
  }[];
  readonly relations: readonly {
    readonly sourceKey: string;
    readonly version: number;
  }[];
  readonly types: readonly {
    readonly sourceKey: string;
    readonly version: number;
  }[];
} {
  return {
    entries: [...catalog.entities]
      .map((entry) => ({
        sourceKey: entry.sourceKey,
        version: entry.expectedVersion ?? 0,
      }))
      .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey)),
    relations: [...relations]
      .map((relation) => ({
        sourceKey: relation.sourceKey,
        version: relation.expectedVersion ?? 0,
      }))
      .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey)),
    types: [...catalog.types]
      .map((type) => ({
        sourceKey: type.sourceKey,
        version: type.expectedVersion ?? 0,
      }))
      .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey)),
  };
}

async function nativeEvidenceSet(
  evidence: readonly CodexReviewEvidenceQuote[],
  sourceRevisionByDocumentRef: ReadonlyMap<
    string,
    { readonly sourceKey: string; readonly revisionToken: string }
  >,
): Promise<
  | readonly {
      readonly evidenceRef: string;
      readonly documentRef: string;
      readonly quote: string;
      readonly quoteDigest: Sha256Digest;
      readonly sourceKey?: string;
      readonly revisionToken?: string;
    }[]
  | undefined
> {
  if (
    evidence.length === 0 ||
    evidence.some(
      (row) =>
        row.blocked ||
        row.method === "unknown" ||
        !row.anchorId.trim() ||
        !row.documentRef.trim() ||
        !row.quote.trim(),
    )
  ) {
    return undefined;
  }
  return Promise.all(
    evidence.map(async (row) => ({
      evidenceRef: row.anchorId,
      documentRef: row.documentRef,
      quote: row.quote,
      quoteDigest: await sha256Digest(row.quote),
      ...(sourceRevisionByDocumentRef.get(row.documentRef) ?? {}),
    })),
  );
}

function mergeRanges(ranges: readonly CanonicalRange[]): CanonicalRange {
  return {
    start: Math.min(...ranges.map((range) => range.start)),
    end: Math.max(...ranges.map((range) => range.end)),
  };
}

async function buildSourceViewsForPlan(
  snapshot: NarrativeCorpusSnapshot,
  plan: WindowPlan,
): Promise<readonly NarrativeSourceView[]> {
  const documentByRef = new Map(
    snapshot.documents.map((document) => [document.ref, document] as const),
  );
  const views: NarrativeSourceView[] = [];
  for (const window of plan.windows) {
    const document = documentByRef.get(window.documentRef);
    if (!document) continue;
    views.push(
      await buildNarrativeSourceView({
        ref: window.sourceRef,
        document,
        documentRange: mergeRanges([
          ...window.ownedRanges,
          ...window.contextRanges,
        ]),
      }),
    );
  }
  return views;
}

function coarseClassForSlug(
  slug: string,
): CodexEntityHypothesis["payload"]["coarseClass"] {
  switch (slug) {
    case "character":
      return "person";
    case "location":
      return "place";
    case "item":
      return "item";
    case "lore":
      return "concept";
    default:
      return "unknown";
  }
}

/** Build opaque K#### / T#### catalogs from local Codex entries + builtin types. */
export function buildCodexStructureCatalogs(args: {
  readonly entries?: readonly {
    readonly id: string;
    readonly name: string | null;
    readonly aliases: string | null;
    readonly type: string;
    readonly version: number;
  }[];
  readonly typeCatalog?: readonly KnowledgeTypeCatalogRecord[];
  /** Project-backed type rows; when supplied, the catalog covers custom types too. */
  readonly projectTypes?: readonly {
    readonly slug: string;
    readonly label: string;
    readonly expectedVersion?: number;
  }[];
  readonly existingEntries?: readonly ExistingEntityCatalogRecord[];
}): {
  readonly existingCatalog: ExistingEntityCatalogRecord[];
  readonly typeCatalog: KnowledgeTypeCatalogRecord[];
  readonly snapshot: CodexStructureCatalogSnapshot;
} {
  const typeCatalog =
    args.typeCatalog && args.typeCatalog.length > 0
      ? [...args.typeCatalog]
      : args.projectTypes !== undefined
        ? args.projectTypes.map((type, index) => ({
            ref: `T${String(index + 1).padStart(4, "0")}`,
            sourceKey: type.slug,
            slug: type.slug,
            label: type.label,
            coarseClassHints: [coarseClassForSlug(type.slug)],
            expectedVersion: type.expectedVersion ?? 1,
          }))
        : BUILTIN_CODEX_TYPES.map((slug, index) => ({
            ref: `T${String(index + 1).padStart(4, "0")}`,
            sourceKey: slug,
            slug,
            label: slug,
            coarseClassHints: [coarseClassForSlug(slug)],
            expectedVersion: 1,
          }));
  const typeRefBySlug = new Map(
    typeCatalog.map((type) => [type.slug, type.ref] as const),
  );
  const existingCatalog =
    args.existingEntries && args.existingEntries.length > 0
      ? [...args.existingEntries]
      : (args.entries ?? []).map((entry, index) => ({
          ref: `K${String(index + 1).padStart(4, "0")}`,
          sourceKey: entry.id,
          name: entry.name ?? "",
          aliases: parseAliases(entry.aliases),
          typeRef:
            typeRefBySlug.get(entry.type) ?? typeCatalog[0]?.ref ?? "T0001",
          expectedVersion: entry.version,
        }));
  return {
    existingCatalog,
    typeCatalog,
    snapshot: {
      entities: existingCatalog.map((entry) => ({
        ref: entry.ref,
        sourceKey: entry.sourceKey,
        name: entry.name,
        typeRef: entry.typeRef,
        expectedVersion: entry.expectedVersion,
        aliases: Array.isArray(entry.aliases)
          ? [...entry.aliases]
          : typeof entry.aliases === "string"
            ? parseAliases(entry.aliases)
            : [],
      })),
      types: typeCatalog.map((type) => ({
        ref: type.ref,
        sourceKey: type.sourceKey,
        slug: type.slug,
        label: type.label,
        expectedVersion: type.expectedVersion,
      })),
    },
  };
}

export function resolveCodexTypeSlug(
  typeRef: string,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
): string {
  return catalog?.types.find((type) => type.ref === typeRef)?.slug ?? typeRef;
}

export function resolveCodexEntitySourceKey(
  entityRef: string,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
): string {
  return (
    catalog?.entities.find((entity) => entity.ref === entityRef)?.sourceKey ??
    entityRef
  );
}

export function catalogEntityDisplayName(
  entityRef: string,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
): string {
  const hit = catalog?.entities.find((entity) => entity.ref === entityRef);
  return hit?.name?.trim() ? hit.name : entityRef;
}

/** Heuristic / test seed for Phase + Base Detail proposals via the planner. */
export interface CodexStructureExtractionPhaseSeed {
  readonly entityId: string;
  readonly anchorDocumentRef: string;
  readonly labelSuggestion?: string | null;
  readonly persistenceReason?: "major-durable" | "multi-moderate-durable";
  readonly facetKey?: string;
  readonly definitionRef?: string;
  readonly nextValue?: ProjectedDetailValue;
  readonly existingValue?: ProjectedDetailValue | null;
  readonly quote?: string;
}

export interface CodexStructureExtractionBaseDetailSeed {
  readonly entityId: string;
  readonly facetKey: string;
  readonly definitionRef?: string;
  readonly value: ProjectedDetailValue;
  readonly temporalEligibility?: "timeless" | "corpus-initial";
  readonly existingValue?: ProjectedDetailValue | null;
  readonly unbound?: boolean;
  /** Resolved source evidence; a quote-only hint is never promoted to evidence. */
  readonly evidence?: readonly CodexReviewEvidenceQuote[];
  readonly quote?: string;
}

/**
 * Build a minimal Entity Hypothesis for heuristic / unit-test paths.
 * Product Dialog must not invent scene-id dummy seeds.
 */
export function buildHeuristicEntityHypothesis(
  seed: CodexStructureExtractionHeuristicSeed,
  index: number,
  createId: () => string = () => crypto.randomUUID(),
): CodexEntityHypothesis {
  const entityId = `ne-${index + 1}`;
  const form = seed.form ?? "proper-name";
  const existingResolution = seed.existingCandidates?.length
    ? {
        status: "ambiguous" as const,
        candidates: seed.existingCandidates.map((candidate) => ({
          ref: candidate.ref,
          score: candidate.score,
          methods: candidate.methods,
        })),
      }
    : seed.existingRef
      ? {
          status: "resolved" as const,
          ref: seed.existingRef,
          method: "exact-name" as const,
        }
      : { status: "none" as const };

  return {
    hypothesisId: createId(),
    clusterRef: `cluster-${index + 1}`,
    payload: {
      entityId,
      canonicalName: seed.surface,
      mentionSurfaces: [
        {
          surface: seed.surface,
          form,
          observationIds: [`obs-${index + 1}`],
        },
      ],
      aliases: (seed.aliases ?? []).map((alias) => ({
        surface: alias.surface,
        status: alias.status,
        identityObservationIds: [],
      })),
      coarseClass: seed.coarseClass ?? "person",
      typeResolution: seed.typeRef
        ? { status: "resolved", typeRef: seed.typeRef }
        : { status: "unresolved" },
      existingResolution,
      summarySuggestion: seed.summarySuggestion ?? null,
    },
  };
}

function recountProjection(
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

function buildPhaseDetailReviewProposals(input: {
  readonly phaseSeeds: readonly CodexStructureExtractionPhaseSeed[];
  readonly baseDetailSeeds: readonly CodexStructureExtractionBaseDetailSeed[];
  readonly existingPhases: readonly ExistingPhaseCatalogRecord[];
  readonly extractionScope: "full-corpus" | "partial";
  readonly entityProposals: readonly CodexEntityReviewProposal[];
  readonly entityLabelById: ReadonlyMap<string, string>;
  readonly createId: () => string;
}): {
  readonly baseDetailProposals: readonly CodexBaseDetailReviewProposal[];
  readonly phaseProposals: readonly CodexPhaseReviewProposal[];
} {
  const entityBindingProposalIds = new Map(
    input.entityProposals.map((proposal) => [
      proposal.proposal.payload.narrativeEntityId,
      proposal.proposalId,
    ]),
  );
  const boundaries: PhaseBoundaryHypothesis[] = input.phaseSeeds.map(
    (seed, index) => ({
      boundaryId: `boundary-${index + 1}`,
      observationRefs: [`phase-obs-${index + 1}`],
      payload: {
        entityId: seed.entityId,
        anchorDocumentRef: seed.anchorDocumentRef,
        labelSuggestion: seed.labelSuggestion ?? null,
        transitions: [
          {
            transitionId: `tr-${index + 1}`,
            durability: "major",
            magnitude: "major",
            facetKey: seed.facetKey ?? "role.current",
          },
        ],
        persistence: {
          kind: "proposal",
          reason: seed.persistenceReason ?? "major-durable",
        },
      },
      epistemic: {
        polarity: "affirmed",
        commitment: "story-fact",
        support: "direct",
        narrativeFrame: "primary",
      },
    }),
  );
  const detailProjections: DetailProjectionHypothesis[] = [
    ...input.phaseSeeds.flatMap((seed, index): DetailProjectionHypothesis[] => {
      if (!seed.definitionRef || !seed.nextValue) return [];
      return [
        {
          projectionId: `phase-proj-${index + 1}`,
          observationRefs: [`phase-obs-${index + 1}`],
          payload: {
            entityId: seed.entityId,
            facetKey: seed.facetKey ?? "role.current",
            destination: "phase",
            scope: {
              kind: "phase",
              boundaryId: `boundary-${index + 1}`,
            },
            binding: {
              status: "resolved",
              definitionRef: seed.definitionRef,
              basis: "confirmed-binding",
            },
            write: { kind: "set", value: seed.nextValue },
            value: seed.nextValue,
          },
        },
      ];
    }),
    ...input.baseDetailSeeds.flatMap(
      (seed, index): DetailProjectionHypothesis[] => {
        if (seed.unbound || !seed.definitionRef) return [];
        return [
          {
            projectionId: `base-proj-${index + 1}`,
            observationRefs: [`base-obs-${index + 1}`],
            payload: {
              entityId: seed.entityId,
              facetKey: seed.facetKey,
              destination: "base",
              scope: {
                kind: "base",
                temporalEligibility: seed.temporalEligibility ?? "timeless",
              },
              binding: {
                status: "resolved",
                definitionRef: seed.definitionRef,
                basis: "confirmed-binding",
              },
              write: { kind: "set", value: seed.value },
              value: seed.value,
            },
          },
        ];
      },
    ),
  ];
  const planned = planPhaseAndDetailProposals({
    boundaries,
    detailProjections,
    existingPhases: input.existingPhases,
    extractionScope: input.extractionScope,
    entityBindingProposalIds,
    createId: input.createId,
  });
  const phaseProposals: CodexPhaseReviewProposal[] = planned.phaseProposals.map(
    (item, index) => {
      const seed =
        input.phaseSeeds[
          Math.min(index, Math.max(0, input.phaseSeeds.length - 1))
        ];
      const binding = item.proposal.payload.binding;
      const hasClearWrite = item.proposal.payload.detailOverrides.some(
        (override) => override.write.kind === "clear",
      );
      const valueDeltas: CodexDetailValueDelta[] =
        item.proposal.payload.detailOverrides.map((override) => ({
          definitionRef: override.definitionRef,
          facetKey: seed?.facetKey,
          previousDisplay: formatProjectedDetailValue(
            seed?.existingValue ?? null,
          ),
          nextDisplay:
            override.write.kind === "set"
              ? formatProjectedDetailValue(override.write.value)
              : override.write.kind === "clear"
                ? "(clear)"
                : "(inherit)",
          writeKind: override.write.kind,
        }));
      const entityLabel =
        input.entityLabelById.get(item.proposal.payload.narrativeEntityId) ??
        item.proposal.payload.narrativeEntityId;
      return {
        proposalId: item.proposal.proposalId,
        revisionId: null,
        proposalKey: item.boundaryId,
        status: "unreviewed",
        applicability: item.blocked ? "blocked" : "applicable",
        displayTitle:
          item.proposal.payload.labelSuggestion ??
          (binding.kind === "create-new"
            ? binding.phase.label
            : `Phase @ ${item.proposal.payload.anchorDocumentRef}`),
        proposal: item.proposal,
        evidence: [
          {
            anchorId: `phase-anchor-${item.proposal.proposalId}`,
            quote: seed?.quote ?? item.proposal.payload.anchorDocumentRef,
            documentRef: item.proposal.payload.anchorDocumentRef,
            method: "exact",
          },
        ],
        safety: buildCodexPhaseProposalSafetyFlags({
          summaryOverrideKind: item.proposal.payload.summaryOverride.kind,
          bindingKind: binding.kind,
          hasConflict: item.blocked,
          bound: true,
          hasClearWrite,
        }),
        entityLabel,
        persistence: {
          kind: "proposal",
          reason: seed?.persistenceReason ?? "major-durable",
        },
        valueDeltas,
        existingPhaseCandidates:
          binding.kind === "unresolved"
            ? binding.candidates.map((candidate) => ({
                ref: candidate.ref,
                score: candidate.score,
              }))
            : [],
        blockedReason: item.blockedReason,
        boundaryId: item.boundaryId,
      };
    },
  );
  const plannedBase: CodexBaseDetailReviewProposal[] =
    planned.baseDetailProposals.map((item, index) => {
      const seed =
        input.baseDetailSeeds.find(
          (candidate) =>
            candidate.entityId === item.proposal.payload.narrativeEntityId &&
            candidate.facetKey === item.proposal.payload.facetKey,
        ) ?? input.baseDetailSeeds[index];
      const entityLabel =
        input.entityLabelById.get(item.proposal.payload.narrativeEntityId) ??
        item.proposal.payload.narrativeEntityId;
      const existingValue = seed?.existingValue ?? null;
      const evidence = seed?.evidence ?? [];
      const evidenceResolved = hasResolvedReviewEvidence(evidence);
      const applicability = evidenceResolved
        ? ("applicable" as const)
        : ("blocked" as const);
      return {
        proposalId: item.proposal.proposalId,
        revisionId: null,
        proposalKey: item.projectionId,
        status: "unreviewed",
        applicability,
        displayTitle: `${entityLabel} · ${item.proposal.payload.facetKey}`,
        proposal: item.proposal,
        evidence,
        safety: buildCodexBaseDetailProposalSafetyFlags({
          temporalEligibility: item.proposal.payload.temporalEligibility,
          existingValue,
          evidenceMethods: evidence.map((row) => row.method),
          bound: true,
          valueKind: item.proposal.payload.value.kind,
        }),
        entityLabel,
        facetKey: item.proposal.payload.facetKey,
        existingValue,
        blockedReason: !evidenceResolved
          ? BLOCKED_REASON_EVIDENCE_UNRESOLVED
          : undefined,
      };
    });
  const unboundBase: CodexBaseDetailReviewProposal[] = input.baseDetailSeeds
    .filter((seed) => seed.unbound || !seed.definitionRef)
    .map((seed, index) => {
      const entityLabel =
        input.entityLabelById.get(seed.entityId) ?? seed.entityId;
      const proposalId = input.createId();
      const evidence = seed.evidence ?? [];
      return {
        proposalId,
        revisionId: null,
        proposalKey: `unbound-base-${index + 1}`,
        status: "unreviewed",
        applicability: "blocked",
        displayTitle: `${entityLabel} · ${seed.facetKey}`,
        proposal: {
          proposalId,
          kind: CODEX_BASE_DETAIL_SET_PROPOSAL_KIND,
          target: {
            kind: "narrative-entity",
            narrativeEntityId: seed.entityId,
          },
          payload: {
            narrativeEntityId: seed.entityId,
            definitionRef: seed.definitionRef ?? "",
            facetKey: seed.facetKey,
            value: seed.value,
            temporalEligibility: seed.temporalEligibility ?? "timeless",
          },
          dependencies: [],
        },
        evidence,
        safety: buildCodexBaseDetailProposalSafetyFlags({
          temporalEligibility: seed.temporalEligibility ?? "timeless",
          existingValue: seed.existingValue ?? null,
          evidenceMethods: evidence.map((row) => row.method),
          bound: false,
          valueKind: seed.value.kind,
        }),
        entityLabel,
        facetKey: seed.facetKey,
        existingValue: seed.existingValue ?? null,
        unbound: true,
        blockedReason: BLOCKED_REASON_DETAIL_UNMAPPED,
      };
    });
  return {
    baseDetailProposals: [...plannedBase, ...unboundBase],
    phaseProposals,
  };
}

let lastRunId: string | null = null;

function artifactCacheScope(input: {
  readonly projectId: string;
  readonly workspacePath?: string | null;
  readonly openRevision?: number | null;
}): NarrativeArtifactCacheScope {
  return {
    projectId: input.projectId,
    workspacePath: input.workspacePath ?? null,
    workspaceOpenRevision: input.openRevision ?? null,
  };
}

/**
 * Stable Apply request / session ids keyed by run + proposal set + pending approved ops.
 * Native は prepared の commit を、同じ session からしか apply させない。
 */
const applyIdsByPlanFingerprint = new Map<
  string,
  { readonly requestId: string; readonly sessionId: string }
>();

function buildApplyPlanFingerprint(
  runId: string,
  proposalSetId: string,
  operations: readonly { proposalId: string; revisionId: string }[],
): string {
  const sortedOps = [...operations]
    .sort((a, b) => a.proposalId.localeCompare(b.proposalId))
    .map((op) => `${op.proposalId}:${op.revisionId}`)
    .join("|");
  return `${runId}\0${proposalSetId}\0${sortedOps}`;
}

/** Per-proposal edit queue so blur saves never race on the same revision. */
const proposalEditQueues = new Map<string, Promise<unknown>>();
let relationApprovalQueue: Promise<unknown> = Promise.resolve();

type ReviewEditScope = {
  readonly runId: string;
  readonly projectId: string;
  readonly workspacePath: string | null;
  readonly openRevision: number | null;
  readonly folderId: string | null;
};

function captureReviewEditScope(
  projection: CodexStructureExtractionReviewProjection,
): ReviewEditScope {
  return {
    runId: projection.runId,
    projectId: projection.projectId,
    workspacePath: projection.workspacePath,
    openRevision: projection.openRevision,
    folderId: projection.folderId ?? null,
  };
}

function reviewEditScopeMatches(
  projection: CodexStructureExtractionReviewProjection | null,
  scope: ReviewEditScope,
): boolean {
  if (!projection) return false;
  return (
    projection.runId === scope.runId &&
    projection.projectId === scope.projectId &&
    projection.workspacePath === scope.workspacePath &&
    projection.openRevision === scope.openRevision &&
    (projection.folderId ?? null) === scope.folderId
  );
}

/**
 * 書き込みの基準：押した時（順番待ちや読み込みに入る前）の作業場（path と開き直しの番号）。
 * projection は画面を閉じても残るので、`ReviewEditScope` の一致だけでは作業場の切り替わりは分からない。
 * 押した時と同じでも、画面の内容を作った作業場でなければ書かない（切り替えの途中に押した分を含む）。
 * 書き込みの直前と、書き込みの後の画面の更新の前に `isCurrent()` を見る。
 */
type ReviewWriteScope = ReturnType<typeof captureWorkspaceWriteScope>;

function captureReviewWriteScope(): ReviewWriteScope {
  const shown = useCodexStructureExtractionStore.getState().projection;
  const pressed = captureWorkspaceWriteScope(shown?.projectId ?? "");
  return {
    projectId: pressed.projectId,
    // 画面の内容が無いまま押した分は、待つ間に内容が入っても書かない。
    isCurrent: () =>
      pressed.isCurrent() &&
      (shown
        ? isCurrentReviewWorkspace(shown)
        : useCodexStructureExtractionStore.getState().projection === null),
  };
}

function enqueueProposalEdit<T>(
  proposalId: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = proposalEditQueues.get(proposalId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  proposalEditQueues.set(
    proposalId,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

function enqueueRelationApproval<T>(work: () => Promise<T>): Promise<T> {
  const next = relationApprovalQueue.catch(() => undefined).then(work);
  relationApprovalQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function resyncReviewAfterEditFailure(
  scope: ReviewEditScope,
  options?: { readonly throwOnError?: boolean },
): Promise<void> {
  if (
    !reviewEditScopeMatches(
      useCodexStructureExtractionStore.getState().projection,
      scope,
    )
  ) {
    return;
  }
  try {
    // Must bypass warm Store — Native may have advanced past a lost IPC response.
    const refreshed = await getCodexStructureExtractionReview(
      scope.runId,
      {
        projectId: scope.projectId,
        workspacePath: scope.workspacePath ?? undefined,
        openRevision: scope.openRevision ?? undefined,
        folderId: scope.folderId ?? undefined,
      },
      { forceNative: true },
    );
    const current = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(current, scope)) {
      return;
    }
    // Native から組み直した projection には live の診断が無いので、同じ run の分を引き継ぐ。
    const skippedRelationalTerms = current?.skippedRelationalTerms;
    const foldedDismissedSurfaces = current?.foldedDismissedSurfaces;
    // 引き継ぎの印は、版も状態も変わっていない提案に残す。
    const carried = new Map(
      current?.proposals
        .filter((proposal) => proposal.carriedOver)
        .map((proposal) => [proposal.proposalId, proposal] as const),
    );
    useCodexStructureExtractionStore.getState().setProjection({
      ...refreshed,
      ...(carried.size > 0
        ? {
            proposals: refreshed.proposals.map((proposal) => {
              const before = carried.get(proposal.proposalId);
              return before?.revisionId === proposal.revisionId &&
                before.status === proposal.status
                ? { ...proposal, carriedOver: true }
                : proposal;
            }),
          }
        : {}),
      ...(current?.carryover ? { carryover: current.carryover } : {}),
      ...(skippedRelationalTerms && skippedRelationalTerms.length > 0
        ? { skippedRelationalTerms }
        : {}),
      ...(foldedDismissedSurfaces && foldedDismissedSurfaces.length > 0
        ? { foldedDismissedSurfaces }
        : {}),
      ...(current?.dismissalsUnavailable
        ? { dismissalsUnavailable: true as const }
        : {}),
      ...(current?.identityCorrectionsUnavailable
        ? { identityCorrectionsUnavailable: true as const }
        : {}),
      ...(current?.identityCorrectionRulesWithoutCatalogEntry
        ? {
            identityCorrectionRulesWithoutCatalogEntry:
              current.identityCorrectionRulesWithoutCatalogEntry,
          }
        : {}),
    });
  } catch (error) {
    // Leave local state untouched; do not resurrect a cleared/foreign projection.
    if (options?.throwOnError) throw error;
  }
}

/**
 * 訂正の規則の当て直しの後に、開いたままの確認画面を Native から読み直して差し替える。当て直しは
 * 確認待ちの提案に新しい版を足すので、古い版のままだと次の承認が落ちる。進行中の編集が終わってから
 * 読み、読めなければ投げる（呼び手が「反映に失敗」として扱う）。確認画面が開いていなければ何もしない
 * （次に開く時に読み直される）。
 */
export async function refreshCodexStructureReviewAfterRuleReapply(): Promise<void> {
  const projection = useCodexStructureExtractionStore.getState().projection;
  if (!projection) return;
  const scope = captureReviewEditScope(projection);
  await Promise.all([...proposalEditQueues.values()]);
  await resyncReviewAfterEditFailure(scope, { throwOnError: true });
}

export function resetCodexStructureExtractionApiCachesForTests(): void {
  lastRunId = null;
  applyIdsByPlanFingerprint.clear();
  proposalEditQueues.clear();
  relationApprovalQueue = Promise.resolve();
}

/**
 * Thin coordinator for structure extraction review:
 * builds heuristic Entity (+ optional Relation) proposals → store projection.
 * AI path is optional (`useAi`); commit is via applyCodexStructureExtractionReview.
 */
export async function startCodexStructureExtraction(
  request: StartCodexStructureExtractionRequest & {
    readonly heuristicSeeds?: readonly CodexStructureExtractionHeuristicSeed[];
    readonly relationSeeds?: readonly CodexStructureExtractionRelationSeed[];
    /** Test seam only — product path always persists Native Run/ProposalSet. */
    readonly skipNativePersist?: boolean;
    readonly phaseSeeds?: readonly CodexStructureExtractionPhaseSeed[];
    readonly baseDetailSeeds?: readonly CodexStructureExtractionBaseDetailSeed[];
    readonly existingPhases?: readonly ExistingPhaseCatalogRecord[];
    readonly extractionScope?: "full-corpus" | "partial";
  },
): Promise<CodexStructureExtractionReviewProjection> {
  // Globally unique across runs (DB PRIMARY KEY); stable within one ProposalSet.
  const createId = (): string => crypto.randomUUID();

  const catalogs = buildCodexStructureCatalogs({
    existingEntries: request.existingEntries,
    typeCatalog: request.typeCatalog,
  });
  const existingCatalog = catalogs.existingCatalog;
  const typeCatalog = catalogs.typeCatalog;
  const catalogSnapshot = catalogs.snapshot;

  let seeds = request.heuristicSeeds ? [...request.heuristicSeeds] : null;
  const evidenceBySurface = new Map<string, CodexReviewEvidenceQuote[]>();
  const evidenceByHypothesisId = new Map<string, CodexReviewEvidenceQuote[]>();
  /** Relation seeding windows (context), separate from Entity surface Evidence. */
  const relationEvidenceBySurface = new Map<
    string,
    CodexReviewEvidenceQuote[]
  >();
  const documentTextsByRef = new Map<string, string>();
  const documentScenesByRef = new Map<
    string,
    { readonly sceneId: string; readonly sceneTitle: string }
  >();
  const skippedRelationalTerms: CodexStructureSkippedRelationalTerm[] = [];
  const foldedDismissedSurfaces: CodexStructureFoldedDismissedSurface[] = [];
  let dismissalsUnavailable = false;
  let identityCorrectionsUnavailable = false;
  let identityCorrectionRulesWithoutCatalogEntry = 0;
  const seedIdentityCorrectionBindings: IdentityCorrectionSeedBinding[] = [];
  let coverageDocumentCount = request.sceneIds.length;
  let coverageWindowCount = Math.max(1, request.sceneIds.length);
  let snapshotDigest: string | null = null;
  let persistenceSnapshot: NarrativeCorpusSnapshot | null = null;
  let sourceRevisionByDocumentRef = new Map<
    string,
    { readonly sourceKey: string; readonly revisionToken: string }
  >();
  const skipNativePersist = Boolean(
    (request as { skipNativePersist?: boolean }).skipNativePersist,
  );
  const bindingOutcome = skipNativePersist
    ? null
    : await runAuthoritativeMutation(request.authority, () =>
        captureNarrativeExtractionWorkspaceBinding(request.workspacePath),
      );
  if (
    bindingOutcome !== null &&
    (bindingOutcome.status !== "current" ||
      !bindingOutcome.value ||
      !isCurrentMutationAuthority(request.authority))
  ) {
    throw new Error(
      "NEX_CHRONICLE_WORKSPACE_AUTHORITY_CHANGED: Workspace or Project authority changed before Codex extraction started",
    );
  }
  const workspaceBinding = bindingOutcome?.value ?? null;
  // DR-CSX-1: the codex-catalog Source token is Native's (a digest of the DB
  // content), never a renderer-derived digest. Capture it before any material
  // is read here, and confirm the caller's catalog is still the DB's.
  const catalogRevision =
    workspaceBinding === null
      ? null
      : await captureCodexCatalogRevision({
          projectId: request.projectId,
          binding: workspaceBinding,
          material: codexCatalogVersionVector(
            catalogSnapshot,
            request.existingRelations ?? [],
          ),
        });

  if (!seeds) {
    const snapshotResult = await buildProjectNarrativeSnapshot({
      projectId: request.projectId,
      folderId: request.folderId,
      language: request.language ?? "ja",
      sceneIds: request.sceneIds,
      authority: request.authority,
    });
    if (!snapshotResult.ok) {
      throw new Error(
        `Snapshot build failed: ${snapshotResult.diagnostics
          .map((diagnostic) => diagnostic.code)
          .join(", ")}`,
      );
    }
    const snapshot = snapshotResult.snapshot;
    persistenceSnapshot = snapshot;
    snapshotDigest = snapshot.digest;
    const windowPlan = planExtractionWindows(snapshot);
    const sourceViews = await buildSourceViewsForPlan(snapshot, windowPlan);
    coverageDocumentCount = snapshot.documents.length;
    coverageWindowCount = Math.max(1, windowPlan.windows.length);
    for (const document of snapshot.documents) {
      documentTextsByRef.set(document.ref, document.canonical.text);
      documentScenesByRef.set(document.ref, {
        sceneId: document.origin.nodeId,
        sceneTitle: document.title,
      });
    }

    // 打ち手 3：候補画面で見送った表記は、名簿に当たらなければ構造抽出でも提案にしない。
    // 読み出しの失敗で抽出を止めない（畳まずに全件を出し、そのことを run に残す）。
    let dismissedKeys: ReadonlySet<string> = new Set();
    try {
      dismissedKeys = await loadDismissedCandidateKeys(request.projectId);
    } catch {
      dismissalsUnavailable = true;
    }
    const prepass = await runEntityCandidatePrepass({
      snapshot,
      sourceViews,
      minimumOccurrenceCount: 1,
      createEvidenceAnchorId: createId,
    });
    seeds = [];
    if (prepass.status === "complete") {
      const identityCorrectionInputs = prepass.seeds.map((seed) => ({
        surface: seed.surface,
        sceneIds: [
          ...new Set(
            seed.occurrences.flatMap((occurrence) => {
              const sceneId = documentScenesByRef.get(
                occurrence.evidence.documentRef,
              )?.sceneId;
              return sceneId ? [sceneId] : [];
            }),
          ),
        ],
      }));
      const identityCorrectionResolutions: Awaited<
        ReturnType<typeof resolveIdentityCorrectionSurfaces>
      >["resolutions"][number][] = [];
      try {
        // 読み取りの IPC は 1 回 2,000 表記まで（ipcContract.ts）。
        for (let at = 0; at < identityCorrectionInputs.length; at += 2_000) {
          const batch = await resolveIdentityCorrectionSurfaces(
            request.projectId,
            identityCorrectionInputs.slice(at, at + 2_000),
          );
          identityCorrectionResolutions.push(...batch.resolutions);
        }
      } catch {
        identityCorrectionsUnavailable = true;
      }
      const identityCorrectionBindingsBySeed = prepass.seeds.map(
        (_seed, index) => {
          const sceneIds = identityCorrectionInputs[index]!.sceneIds;
          const byScene = identityCorrectionsUnavailable
            ? []
            : (identityCorrectionResolutions[index]?.byScene ?? []);
          const summary = identityCorrectionsUnavailable
            ? null
            : summarizeRuleOutcome(byScene);
          if (summary?.kind !== "rule") {
            return { summary, entityRef: null, sceneIds, byScene };
          }
          const entityRef = catalogRefForEntry(
            catalogSnapshot,
            summary.entryId,
          );
          if (!entityRef) {
            identityCorrectionRulesWithoutCatalogEntry += 1;
            return { summary: null, entityRef: null, sceneIds, byScene };
          }
          return { summary, entityRef, sceneIds, byScene };
        },
      );

      for (const [seedIndex, seed] of prepass.seeds.entries()) {
        const identityCorrectionBinding =
          identityCorrectionBindingsBySeed[seedIndex]!;
        const { fields, excludedRuleRevisionIds, matchWithoutExclusions } =
          matchIdentityCorrectionSurface(
            seed.surface,
            seed.features.appearsAsProperName,
            existingCatalog,
            typeCatalog,
            identityCorrectionsUnavailable
              ? undefined
              : identityCorrectionResolutions[seedIndex],
          );
        // 規則が当たる表記（場面で分かれる・食い違う場合も）は落とさず、確認待ちに出す。
        if (
          !identityCorrectionBinding.summary &&
          !fields.existingRef &&
          !fields.existingCandidates
        ) {
          // 関係の呼び名と見送り済み表記は、通常どおり名簿に当たらなければ落とす。
          const relationalKind = relationalTermKind(seed.surface);
          if (relationalKind) {
            skippedRelationalTerms.push({
              surface: seed.surface,
              kind: relationalKind,
            });
            continue;
          }
          const surfaceKey = candidateKey(seed.surface);
          if (dismissedKeys.has(surfaceKey)) {
            foldedDismissedSurfaces.push({
              surface: seed.surface,
              key: surfaceKey,
            });
            continue;
          }
        }
        evidenceBySurface.set(
          seed.surface,
          seed.occurrences.map((occurrence) => ({
            anchorId: occurrence.evidence.id,
            quote: occurrence.evidence.quote,
            documentRef: occurrence.evidence.documentRef,
            ...documentScenesByRef.get(occurrence.evidence.documentRef),
            method: occurrence.evidence.method,
            blocked: false,
          })),
        );
        relationEvidenceBySurface.set(
          seed.surface,
          buildRelationEvidenceFromOccurrences(
            seed.occurrences,
            documentTextsByRef,
            documentScenesByRef,
          ),
        );
        seedIdentityCorrectionBindings.push({
          ...identityCorrectionBinding,
          excludedRuleRevisionIds,
          matchWithoutExclusions,
        });
        seeds.push({
          surface: seed.surface,
          form: seed.features.appearsAsProperName ? "proper-name" : "alias",
          coarseClass: seed.features.appearsAsProperName ? "person" : "unknown",
          ...fields,
          evidence: evidenceBySurface.get(seed.surface),
        });
      }
    }
  } else {
    seedIdentityCorrectionBindings.push(
      ...(seeds ?? []).map(() => ({
        summary: null,
        entityRef: null,
        sceneIds: [],
      })),
    );
    for (const seed of seeds) {
      if (seed.evidence?.length) {
        evidenceBySurface.set(seed.surface, [...seed.evidence]);
        // Unit-test / injected seeds already carry Relation windows as quotes.
        relationEvidenceBySurface.set(seed.surface, [...seed.evidence]);
      }
    }
  }

  const seedGroups = splitIdentityCorrectionSeedGroups(
    (seeds ?? []).map((seed, index) => ({
      seed,
      binding: seedIdentityCorrectionBindings[index]!,
      relationEvidence: relationEvidenceBySurface.get(seed.surface),
    })),
    catalogSnapshot,
  );
  seeds = seedGroups.map(({ seed }) => seed);
  seedIdentityCorrectionBindings.splice(
    0,
    seedIdentityCorrectionBindings.length,
    ...seedGroups.map(({ binding }) => binding),
  );
  const relationEvidenceByHypothesisId = new Map<
    string,
    CodexReviewEvidenceQuote[]
  >();

  // Injected seeds are a test seam, but a production persistence attempt still
  // needs an immutable source revision token. Build the source snapshot here
  // rather than deriving a placeholder token from the run id.
  if (!skipNativePersist && !snapshotDigest) {
    const snapshotResult = await buildProjectNarrativeSnapshot({
      projectId: request.projectId,
      folderId: request.folderId,
      language: request.language ?? "ja",
      sceneIds: request.sceneIds,
      authority: request.authority,
    });
    if (!snapshotResult.ok) {
      throw new Error(
        `Snapshot build failed: ${snapshotResult.diagnostics
          .map((diagnostic) => diagnostic.code)
          .join(", ")}`,
      );
    }
    snapshotDigest = snapshotResult.snapshot.digest;
    persistenceSnapshot = snapshotResult.snapshot;
  }

  // Optional AI path reserved for later wiring (runEntityResolutionTask).
  if (request.useAi) {
    // Keep stub: callers may set useAi without requiring live models in tests.
  }

  const hypotheses = (seeds ?? []).map((seed, index) =>
    buildHeuristicEntityHypothesis(seed, index, createId),
  );
  const seedByHypothesisId = new Map<
    string,
    CodexStructureExtractionHeuristicSeed
  >();
  hypotheses.forEach((hypothesis, index) => {
    seedByHypothesisId.set(hypothesis.hypothesisId, seeds![index]!);
    const evidence = seeds?.[index]?.evidence;
    if (evidence?.length) {
      evidenceByHypothesisId.set(hypothesis.hypothesisId, [...evidence]);
    }
    const relationEvidence = seedGroups[index]?.relationEvidence;
    if (relationEvidence) {
      relationEvidenceByHypothesisId.set(hypothesis.hypothesisId, [
        ...relationEvidence,
      ]);
    }
  });
  const identityCorrectionByHypothesisId = new Map<
    string,
    (typeof seedIdentityCorrectionBindings)[number]
  >();
  hypotheses.forEach((hypothesis, index) => {
    identityCorrectionByHypothesisId.set(
      hypothesis.hypothesisId,
      seedIdentityCorrectionBindings[index] ?? {
        summary: null,
        entityRef: null,
        sceneIds: [],
      },
    );
  });

  const planned = planBindCodexEntityProposals({
    hypotheses,
    createId,
  });

  const proposals: CodexEntityReviewProposal[] = planned.map((item) => {
    const binding = item.proposal.payload.binding;
    const correction = identityCorrectionByHypothesisId.get(item.hypothesisId);
    const identityRuleExclusionApplied =
      (correction?.excludedRuleRevisionIds?.length ?? 0) > 0;
    const seed = seedByHypothesisId.get(item.hypothesisId);
    const hasProperName = (seed?.form ?? "proper-name") === "proper-name";
    const aliasesAllExplicit = item.proposal.payload.aliases.every(
      (alias) => alias.status === "explicit",
    );
    return {
      proposalId: item.proposal.proposalId,
      revisionId: null,
      proposalKey: item.hypothesisId,
      status: "unreviewed" as const,
      applicability: item.blocked
        ? ("blocked" as const)
        : ("applicable" as const),
      displayTitle: item.proposal.payload.canonicalName,
      originSurface: item.proposal.payload.canonicalName,
      proposal: item.proposal,
      evidence: (() => {
        const quotes = evidenceByHypothesisId.get(item.hypothesisId);
        if (quotes?.length) return quotes;
        return [
          {
            anchorId: `missing-${item.proposal.proposalId}`,
            quote: "",
            documentRef: "",
            method: "unknown" as const,
            blocked: true,
          },
        ];
      })(),
      safety: buildCodexEntityProposalSafetyFlags({
        bindingKind: binding.kind,
        identityRuleExclusionApplied,
        typeStatus: item.proposal.payload.typeResolution.status,
        evidenceMethods: (() => {
          const quotes = evidenceByHypothesisId.get(item.hypothesisId);
          return quotes?.length
            ? quotes.map((row) => row.method)
            : (["unknown"] as const);
        })(),
        hasExistingCandidates: binding.kind !== "create-new",
        hasProperNameMention: hasProperName,
        aliasesAllExplicit,
        hasRelationDeps: item.proposal.dependencies.length > 0,
      }),
      blockedReason: item.blockedReason,
      hypothesisId: item.hypothesisId,
      identityRuleExclusionApplied,
      ...(correction?.summary?.kind === "conflict"
        ? { learnedRuleConflict: true }
        : {}),
    };
  });

  const entityLabelById = new Map(
    proposals.map((proposal) => [
      proposal.proposal.payload.narrativeEntityId,
      proposal.displayTitle,
    ]),
  );

  const relationSeeds =
    request.relationSeeds ??
    deriveRelationSeedsFromCoMentions({
      proposals: proposals.map((proposal) => ({
        proposalId: proposal.proposalId,
        displayTitle: proposal.displayTitle,
        narrativeEntityId: proposal.proposal.payload.narrativeEntityId,
        evidence:
          relationEvidenceByHypothesisId.get(proposal.proposalKey) ??
          proposal.evidence,
      })),
      documentTexts: documentTextsByRef,
    });

  const existingRelations: readonly ExistingRelationCatalogRecord[] =
    request.existingRelations ?? [];

  const resolveEndpointEntryId = (narrativeEntityId: string): string | null => {
    const entity = proposals.find(
      (proposal) =>
        proposal.proposal.payload.narrativeEntityId === narrativeEntityId,
    );
    if (!entity) return null;
    const binding = entity.proposal.payload.binding;
    if (binding.kind !== "bind-existing") return null;
    return resolveCodexEntitySourceKey(binding.entityRef, catalogSnapshot);
  };

  const relationProposals: CodexRelationReviewProposal[] =
    relationSeeds.flatMap((seed, index): CodexRelationReviewProposal[] => {
      const hypothesis: CodexRelationHypothesis = {
        hypothesisId: createId(),
        observationRefs: [`rel-obs-${index + 1}`],
        subjectResolved: true,
        objectResolved: true,
        payload: {
          subjectEntityId: seed.subjectEntityId,
          objectEntityId: seed.objectEntityId,
          predicate: seed.predicate,
          family: "social",
          validity: seed.validity ?? "current",
          directionality: seed.directionality ?? "directed",
          forwardLabelSuggestion: seed.forwardLabel,
          inverseLabelSuggestion: seed.inverseLabel ?? null,
        },
        epistemic: {
          polarity: "affirmed",
          commitment: "story-fact",
          support: "direct",
          narrativeFrame: "primary",
        },
      };
      const created = createCodexRelationProposalFromHypothesis({
        hypothesis,
        gate: { kind: "proposal", validity: seed.validity ?? "current" },
        logicalRef: `rel-${index + 1}`,
        relation: {
          relationType: seed.predicate,
          directionality: seed.directionality ?? "directed",
          forwardLabel: seed.forwardLabel,
          inverseLabel: seed.inverseLabel ?? null,
        },
        dependencyProposalIds: seed.dependencyProposalIds ?? [],
        createId,
      });
      if (!created) return [];
      const subjectLabel =
        seed.subjectLabel ??
        entityLabelById.get(seed.subjectEntityId) ??
        seed.subjectEntityId;
      const objectLabel =
        seed.objectLabel ??
        entityLabelById.get(seed.objectEntityId) ??
        seed.objectEntityId;

      const fromEntryId = resolveEndpointEntryId(seed.subjectEntityId);
      const toEntryId = resolveEndpointEntryId(seed.objectEntityId);
      const provisionalSemanticKey =
        fromEntryId && toEntryId
          ? buildCodexRelationSemanticKey({
              projectId: request.projectId,
              fromCodexId: fromEntryId,
              toCodexId: toEntryId,
              relationType: seed.predicate,
              directionality: seed.directionality ?? "directed",
              forwardLabel: seed.forwardLabel,
              inverseLabel: seed.inverseLabel ?? null,
            })
          : null;
      const existingMatch = matchExistingCodexRelation(
        provisionalSemanticKey,
        existingRelations,
      );
      if (existingMatch.status === "already-satisfied") {
        const evidenceQuotes =
          seed.evidenceQuotes && seed.evidenceQuotes.length > 0
            ? seed.evidenceQuotes
            : seed.quote && seed.documentRef
              ? [
                  {
                    quote: seed.quote,
                    documentRef: seed.documentRef,
                    anchorId:
                      seed.anchorId ?? `rel-anchor-${created.proposalId}`,
                  },
                ]
              : [];
        return [
          {
            proposalId: created.proposalId,
            revisionId: null,
            proposalKey: hypothesis.hypothesisId,
            status: "unreviewed" as const,
            applicability: "already-satisfied" as const,
            displayTitle: `${subjectLabel} → ${seed.forwardLabel} → ${objectLabel}`,
            proposal: created,
            evidence: evidenceQuotes.map((row) => ({
              anchorId: row.anchorId,
              quote: row.quote,
              documentRef: row.documentRef,
              ...documentScenesByRef.get(row.documentRef),
              method: "exact" as const,
              blocked: false,
            })),
            subjectLabel,
            objectLabel,
            blockedReason: BLOCKED_REASON_RELATION_EXISTS,
            existingRelationRef: existingMatch.existingRef,
            hypothesisId: hypothesis.hypothesisId,
          },
        ];
      }

      const blockedDeps = !relationEndpointsReady(
        {
          proposal: created,
        },
        proposals,
      );
      return [
        {
          proposalId: created.proposalId,
          revisionId: null,
          proposalKey: hypothesis.hypothesisId,
          status: "unreviewed" as const,
          applicability: blockedDeps
            ? ("blocked" as const)
            : ("applicable" as const),
          displayTitle: `${subjectLabel} → ${seed.forwardLabel} → ${objectLabel}`,
          proposal: created,
          evidence: (() => {
            const quotes =
              seed.evidenceQuotes && seed.evidenceQuotes.length > 0
                ? seed.evidenceQuotes
                : seed.quote && seed.documentRef
                  ? [
                      {
                        quote: seed.quote,
                        documentRef: seed.documentRef,
                        anchorId:
                          seed.anchorId ?? `rel-anchor-${created.proposalId}`,
                      },
                    ]
                  : [];
            if (quotes.length === 0) {
              return [
                {
                  anchorId: `rel-anchor-${created.proposalId}`,
                  quote: "",
                  documentRef: "",
                  method: "unknown" as const,
                  blocked: true,
                },
              ];
            }
            return quotes.map((row) => ({
              anchorId: row.anchorId,
              quote: row.quote,
              documentRef: row.documentRef,
              ...documentScenesByRef.get(row.documentRef),
              method: "exact" as const,
              blocked: false,
            }));
          })(),
          subjectLabel,
          objectLabel,
          blockedReason: blockedDeps
            ? "先に両端の Entity proposal を承認してください"
            : undefined,
          hypothesisId: hypothesis.hypothesisId,
        },
      ];
    });

  const phaseDetailDrafts = buildPhaseDetailReviewProposals({
    phaseSeeds: request.phaseSeeds ?? [],
    baseDetailSeeds: request.baseDetailSeeds ?? [],
    existingPhases: request.existingPhases ?? [],
    extractionScope: request.extractionScope ?? "partial",
    entityProposals: proposals,
    entityLabelById,
    createId,
  });

  let runId = createId();
  let proposalSetId: string | null = `proposal-set-${runId}`;
  let finalProposals: CodexEntityReviewProposal[];
  // 前の解析の判断の引き継ぎ（画面の通知と印だけで、native の出力には足さない）。
  let carryoverNotice: CodexStructureExtractionReviewProjection["carryover"];
  let carriedProposalIds: ReadonlySet<string> = new Set();
  let finalRelations: CodexRelationReviewProposal[];
  let finalBaseDetailProposals: CodexBaseDetailReviewProposal[];
  let finalPhaseProposals: CodexPhaseReviewProposal[];
  let runStatus: CodexStructureExtractionReviewProjection["status"] =
    "completed";
  let taskCounts = {
    ...emptyCodexTaskCounts(),
    completed: hypotheses.length + relationProposals.length,
  };

  if (!skipNativePersist) {
    if (workspaceBinding === null) {
      throw new Error(
        "NEX_CHRONICLE_WORKSPACE_BINDING_INVALID: Codex persistence requires a Native workspace binding",
      );
    }
    const sourceRevisionToken = snapshotDigest;
    if (!sourceRevisionToken) {
      throw new Error(
        "Cannot persist Codex structure proposals without a snapshot revision digest",
      );
    }
    const createdRun = await createRun(
      {
        projectId: request.projectId,
        surfacePathId: CODEX_STRUCTURE_EXTRACT_SURFACE_PATH,
        scopeJson: {
          folderId: request.folderId,
          sceneIds: [...request.sceneIds],
        },
        specJson: {
          domain: "codex",
          version: 1,
          taskChain: [CODEX_STRUCTURE_TASK_KIND],
        },
        specDigest: await sha256Digest("codex.structure.extract.v1"),
        snapshotDigest: sourceRevisionToken,
        coverageJson: {
          mode: "complete",
          documentCount: coverageDocumentCount,
          windowCount: coverageWindowCount,
        },
        catalogDigest: catalogRevision?.revisionToken,
        tasks: [
          {
            taskKind: CODEX_STRUCTURE_TASK_KIND,
            priority: 1,
            inputJson: { stage: 1 },
          },
        ],
      },
      workspaceBinding,
    );
    runId = createdRun.runId;
    if (!persistenceSnapshot) {
      throw new Error(
        "Cannot persist Codex proposals without a sealed snapshot",
      );
    }
    if (!catalogRevision) {
      throw new Error(
        "Cannot persist Codex proposals without the Native Codex catalog revision",
      );
    }
    const catalogRevisionToken = catalogRevision.revisionToken;
    const sourceBasis = [
      ...buildSnapshotSourceBasis(runId, persistenceSnapshot),
      {
        sourceKind: "codex-catalog",
        sourceKey: `project:codex-catalog:${request.projectId}`,
        revisionToken: catalogRevisionToken,
      },
    ];
    sourceRevisionByDocumentRef = new Map(
      persistenceSnapshot.documents.flatMap((document) => {
        if (document.origin.kind !== "project-node") return [];
        return [
          [
            document.ref,
            {
              sourceKey: `project:scene:${document.origin.nodeId}`,
              revisionToken: `v${document.origin.sourceVersion}@${document.origin.sourceUpdatedAt}`,
            },
          ] as const,
        ];
      }),
    );

    let claim: ClaimTaskResult | null = null;
    try {
      claim = await narrativeExtractionClaimTask(
        {
          runId,
          projectId: request.projectId,
          leaseOwner: CODEX_STRUCTURE_LEASE_OWNER,
          taskKinds: [CODEX_STRUCTURE_TASK_KIND],
        },
        workspaceBinding,
      );
      if (!claim.claimed || !claim.task) {
        throw new Error(`Failed to claim task ${CODEX_STRUCTURE_TASK_KIND}`);
      }
      const claimedTask = claim.task;
      const buildEnvelope = async (
        proposalSchemaId: string,
        evidence: readonly CodexReviewEvidenceQuote[],
      ) => {
        const evidenceSet = await nativeEvidenceSet(
          evidence,
          sourceRevisionByDocumentRef,
        );
        if (!evidenceSet) return undefined;
        return buildNativeReconciliationEnvelope({
          runId,
          taskId: claimedTask.taskId,
          sourceRevisionToken,
          sourceBasis,
          proposalSchemaId,
          reconcilerId: "grimodex.codex-structure-extraction",
          evidenceSet,
        });
      };

      const saved = await saveProposalSet(
        {
          runId,
          projectId: request.projectId,
          setKind: CODEX_STRUCTURE_PROPOSAL_SET_KIND,
          summaryJson: {
            proposalCount:
              proposals.length +
              relationProposals.length +
              phaseDetailDrafts.baseDetailProposals.length +
              phaseDetailDrafts.phaseProposals.length,
            catalog: catalogSnapshot,
            existingRelations,
            // Immutable across append_revision: Relation dependency graph keyed by
            // stable proposal IDs (also sent as ProposalSeed.proposalId below).
            relationDependencies: Object.fromEntries(
              relationProposals.map((proposal) => [
                proposal.proposalId,
                proposal.proposal.dependencies,
              ]),
            ),
          },
          proposals: [
            ...(await Promise.all(
              proposals.map(async (proposal) => ({
                proposalId: proposal.proposalId,
                proposalKey: proposal.proposalKey,
                kind: CODEX_ENTITY_BIND_PROPOSAL_KIND,
                reconciliationEnvelope: await buildEnvelope(
                  "narrative.codex-entity.bind",
                  proposal.evidence,
                ),
                payloadJson: buildCodexReviewRevisionEnvelope({
                  reviewPayload: proposal.proposal.payload,
                }) as unknown as Record<string, unknown>,
              })),
            )),
            ...(await Promise.all(
              relationProposals.map(async (proposal) => ({
                proposalId: proposal.proposalId,
                proposalKey: proposal.proposalKey,
                kind: CODEX_RELATION_CREATE_PROPOSAL_KIND,
                reconciliationEnvelope: await buildEnvelope(
                  "narrative.codex-relation.create",
                  proposal.evidence,
                ),
                // Domain payload only — dependencies live in summaryJson.
                payloadJson: buildCodexReviewRevisionEnvelope({
                  reviewPayload: proposal.proposal.payload,
                }) as unknown as Record<string, unknown>,
              })),
            )),
            ...(await Promise.all(
              phaseDetailDrafts.baseDetailProposals.map(async (proposal) => ({
                proposalId: proposal.proposalId,
                proposalKey: proposal.proposalKey,
                kind: CODEX_BASE_DETAIL_SET_PROPOSAL_KIND,
                reconciliationEnvelope: await buildEnvelope(
                  "narrative.codex-base-detail.set",
                  proposal.evidence,
                ),
                payloadJson: buildCodexReviewRevisionEnvelope({
                  reviewPayload: proposal.proposal.payload,
                }) as unknown as Record<string, unknown>,
              })),
            )),
            ...(await Promise.all(
              phaseDetailDrafts.phaseProposals.map(async (proposal) => ({
                proposalId: proposal.proposalId,
                proposalKey: proposal.proposalKey,
                kind: CODEX_PHASE_BIND_PROPOSAL_KIND,
                reconciliationEnvelope: await buildEnvelope(
                  "narrative.codex-phase.bind",
                  proposal.evidence,
                ),
                payloadJson: buildCodexReviewRevisionEnvelope({
                  reviewPayload: proposal.proposal.payload,
                }) as unknown as Record<string, unknown>,
              })),
            )),
          ],
        },
        workspaceBinding,
      );
      proposalSetId = saved.proposalSetId;
      const byKey = new Map(
        saved.proposals.map((seed) => [seed.proposalKey, seed] as const),
      );
      finalProposals = proposals.map((proposal) => {
        const seed = byKey.get(proposal.proposalKey);
        if (!seed?.revisionId) {
          throw new Error(
            `Missing Native revision for entity key ${proposal.proposalKey}`,
          );
        }
        if (seed.proposalId !== proposal.proposalId) {
          throw new Error(
            `Native remapped entity proposalId for ${proposal.proposalKey}; expected stable client id`,
          );
        }
        return {
          ...proposal,
          proposalId: seed.proposalId,
          revisionId: seed.revisionId,
          reconciliationEnvelopeDigest: seed.reconciliationEnvelopeDigest,
          status: seed.status ?? proposal.status,
        };
      });
      finalRelations = relationProposals.map((proposal) => {
        const seed = byKey.get(proposal.proposalKey);
        if (!seed?.revisionId) {
          throw new Error(
            `Missing Native revision for relation key ${proposal.proposalKey}`,
          );
        }
        if (seed.proposalId !== proposal.proposalId) {
          throw new Error(
            `Native remapped relation proposalId for ${proposal.proposalKey}; expected stable client id`,
          );
        }
        return {
          ...proposal,
          proposalId: seed.proposalId,
          revisionId: seed.revisionId,
          reconciliationEnvelopeDigest: seed.reconciliationEnvelopeDigest,
          status: seed.status ?? proposal.status,
        };
      });
      finalBaseDetailProposals = phaseDetailDrafts.baseDetailProposals.map(
        (proposal) => {
          const seed = byKey.get(proposal.proposalKey);
          if (!seed?.revisionId) {
            throw new Error(
              `Missing Native revision for Base Detail key ${proposal.proposalKey}`,
            );
          }
          if (seed.proposalId !== proposal.proposalId) {
            throw new Error(
              `Native remapped Base Detail proposalId for ${proposal.proposalKey}; expected stable client id`,
            );
          }
          return {
            ...proposal,
            proposalId: seed.proposalId,
            revisionId: seed.revisionId,
            reconciliationEnvelopeDigest: seed.reconciliationEnvelopeDigest,
            status: seed.status ?? proposal.status,
          };
        },
      );
      finalPhaseProposals = phaseDetailDrafts.phaseProposals.map((proposal) => {
        const seed = byKey.get(proposal.proposalKey);
        if (!seed?.revisionId) {
          throw new Error(
            `Missing Native revision for Phase key ${proposal.proposalKey}`,
          );
        }
        if (seed.proposalId !== proposal.proposalId) {
          throw new Error(
            `Native remapped Phase proposalId for ${proposal.proposalKey}; expected stable client id`,
          );
        }
        return {
          ...proposal,
          proposalId: seed.proposalId,
          revisionId: seed.revisionId,
          reconciliationEnvelopeDigest: seed.reconciliationEnvelopeDigest,
          status: seed.status ?? proposal.status,
        };
      });

      const correctionRuleCounts = {
        applied: 0,
        unchanged: 0,
        conflict: 0,
        sceneSplit: 0,
        stale: 0,
        failed: 0,
        entryMissing: identityCorrectionRulesWithoutCatalogEntry,
        resolveUnavailable: identityCorrectionsUnavailable ? 1 : 0,
      };
      type CorrectionApplyItem = Parameters<
        typeof applyIdentityCorrectionExtraction
      >[2][number];
      const correctionItems: CorrectionApplyItem[] = [];
      for (const proposal of finalProposals) {
        const binding = identityCorrectionByHypothesisId.get(
          proposal.proposalKey,
        );
        if (!binding || !proposal.revisionId) continue;
        const { summary, excludedRuleRevisionIds } = binding;
        const baseItem = {
          proposalId: proposal.proposalId,
          expectedRevisionId: proposal.revisionId,
          surface: proposal.proposal.payload.canonicalName,
          sceneIds: binding.sceneIds,
          ruleRevisionIds:
            summary?.ruleRevisionIds.slice(
              0,
              MAX_RULE_REVISIONS_PER_ITEM -
                (excludedRuleRevisionIds?.length ? 1 : 0),
            ) ??
            excludedRuleRevisionIds?.slice(0, MAX_RULE_REVISIONS_PER_ITEM) ??
            [],
        };
        if (!summary) {
          if (proposal.identityRuleExclusionApplied) {
            correctionItems.push({
              ...baseItem,
              outcome: "unchanged",
              reasonCode: "surface-entry-excluded",
            });
          }
          continue;
        }
        const exclusions = excludedRuleRevisionIds?.slice(
          0,
          MAX_RULE_REVISIONS_PER_ITEM - baseItem.ruleRevisionIds.length,
        );
        const ruleItem = {
          ...baseItem,
          ...(exclusions?.length
            ? { excludedRuleRevisionIds: exclusions }
            : {}),
        };
        if (summary.kind === "rule") {
          if (!binding.entityRef) continue;
          if (isBoundToRef(proposal.proposal.payload, binding.entityRef)) {
            correctionItems.push({
              ...ruleItem,
              outcome: "unchanged",
              reasonCode: "already-bound",
            });
          } else if (!proposal.reconciliationEnvelopeDigest) {
            correctionRuleCounts.failed += 1;
          } else {
            correctionItems.push({
              ...ruleItem,
              outcome: "applied",
              reasonCode: "rule-bound",
              payloadJson: buildCodexReviewRevisionEnvelope({
                reviewPayload: bindPayloadToRuleEntry(
                  proposal.proposal.payload,
                  binding.entityRef,
                ),
              }) as unknown as Record<string, unknown>,
              inheritReconciliationEnvelope: {
                parentRevisionId: proposal.revisionId,
                expectedEnvelopeDigest: proposal.reconciliationEnvelopeDigest,
              },
            });
          }
        } else {
          correctionItems.push({
            ...ruleItem,
            outcome: summary.kind,
            reasonCode:
              summary.kind === "conflict" ? "rule-conflict" : "scene-split",
          });
        }
      }

      for (let at = 0; at < correctionItems.length; at += 2_000) {
        const batch = correctionItems.slice(at, at + 2_000);
        try {
          const outcome = await runAuthoritativeMutation(
            request.authority,
            () =>
              applyIdentityCorrectionExtraction(
                request.projectId,
                runId,
                batch,
              ),
          );
          if (outcome.status !== "current") {
            correctionRuleCounts.failed += batch.length;
            continue;
          }
          const result = outcome.value;
          correctionRuleCounts.applied += result.outcomeCounts.applied;
          correctionRuleCounts.unchanged += result.outcomeCounts.unchanged;
          correctionRuleCounts.conflict += result.outcomeCounts.conflict;
          correctionRuleCounts.sceneSplit +=
            result.outcomeCounts["scene-split"];
          correctionRuleCounts.stale += result.outcomeCounts.stale;
          const resultByProposalId = new Map(
            result.items.map((item) => [item.proposalId, item] as const),
          );
          finalProposals = finalProposals.map((proposal) => {
            const applied = resultByProposalId.get(proposal.proposalId);
            const entityRef = identityCorrectionByHypothesisId.get(
              proposal.proposalKey,
            )?.entityRef;
            // すでに規則の結び先だった提案（適用の記録は「すでに結んである」）にも印を付ける。
            if (
              applied?.outcome === "unchanged" &&
              entityRef &&
              isBoundToRef(proposal.proposal.payload, entityRef)
            ) {
              return { ...proposal, learnedRuleBound: true };
            }
            if (applied?.outcome !== "applied" || !entityRef) return proposal;

            const payload = bindPayloadToRuleEntry(
              proposal.proposal.payload,
              entityRef,
            );
            const nextProposal = bindExistingCodexEntityProposal(payload, {
              proposalId: proposal.proposal.proposalId,
              dependencies: proposal.proposal.dependencies,
            });
            const evidenceResolved = hasResolvedReviewEvidence(
              proposal.evidence,
            );
            const applicability = evidenceResolved
              ? ("applicable" as const)
              : ("blocked" as const);
            return {
              ...proposal,
              proposal: nextProposal,
              revisionId: applied.revisionId,
              reconciliationEnvelopeDigest:
                applied.reconciliationEnvelopeDigest,
              status: "unreviewed",
              applicability,
              blockedReason: evidenceResolved
                ? undefined
                : BLOCKED_REASON_EVIDENCE_UNRESOLVED,
              safety: buildCodexEntityProposalSafetyFlags({
                bindingKind: payload.binding.kind,
                identityRuleExclusionApplied:
                  proposal.identityRuleExclusionApplied,
                typeStatus: payload.typeResolution.status,
                evidenceMethods: proposal.evidence.map((row) => row.method),
                hasExistingCandidates: true,
                hasProperNameMention: true,
                aliasesAllExplicit: payload.aliases.every(
                  (alias) => alias.status === "explicit",
                ),
              }),
              compiledOperation: null,
              application: null,
              // 規則が結び先を決めた提案（開き直した時は Native の読み取りから付く）。
              learnedRuleBound: true,
            };
          });
        } catch {
          correctionRuleCounts.failed += batch.length;
        }
      }

      // 前の解析で作者がした判断を写す（訂正の規則の後。規則が当たった提案には写さない）。
      const carried = await carryOverCodexJudgments({
        projectId: request.projectId,
        folderId: request.folderId,
        runId,
        workspaceBinding,
        authority: request.authority,
        proposals: finalProposals,
        // 適用の記録に載らなかった提案（結び先が名簿に無いなど）も、規則が当たった扱いにする。
        ruleProposalIds: new Set(
          finalProposals
            .filter((proposal) => {
              const binding = identityCorrectionByHypothesisId.get(
                proposal.proposalKey,
              );
              return (
                binding?.summary || binding?.excludedRuleRevisionIds?.length
              );
            })
            .map((proposal) => proposal.proposalId),
        ),
        catalog: catalogSnapshot,
        refresh: withRefreshedEntityState,
        canAddSurfaceAlias: async (review, proposals) =>
          surfaceAliasVerdictForReview(
            review,
            { proposals, catalog: catalogSnapshot },
            await readCurrentCodexEntries(request.projectId).catch(
              () => undefined,
            ),
          ).ok,
      });
      finalProposals = carried.proposals;
      carryoverNotice = carried.notice;
      carriedProposalIds = carried.carriedProposalIds;

      // 結び先が変わったときだけ関係を引き直す。規則も写しも無ければ抽出の結果は変わらない。
      if (correctionRuleCounts.applied > 0 || carried.bindingChanged) {
        finalRelations = [
          ...rematchCodexRelationProposals({
            entities: finalProposals,
            relations: finalRelations,
            projectId: request.projectId,
            existingRelations,
            catalog: catalogSnapshot,
          }),
        ];
      }

      // Terminal "適用不要" decisions so already-satisfied rows leave resumable
      // unreviewed queues and survive cold-start without Apply attempts.
      for (const proposal of finalRelations) {
        const revisionId = proposal.revisionId;
        if (proposal.applicability !== "already-satisfied" || !revisionId) {
          continue;
        }
        const outcome = await runAuthoritativeMutation(request.authority, () =>
          appendDecision({
            runId,
            projectId: request.projectId,
            proposalId: proposal.proposalId,
            revisionId,
            decision: "deferred",
            decisionJson: {
              reason: "already-satisfied",
              existingRelationRef: proposal.existingRelationRef ?? null,
            },
            createdBy: CODEX_STRUCTURE_LEASE_OWNER,
          }),
        );
        if (outcome.status !== "current") {
          throw new Error(
            "NEX_CHRONICLE_WORKSPACE_AUTHORITY_CHANGED: Workspace changed before Codex terminal decision",
          );
        }
      }

      const evidenceByProposalId: Record<
        string,
        readonly CodexReviewEvidenceQuote[]
      > = {};
      const relationLabelsByProposalId: Record<
        string,
        { subjectLabel: string; objectLabel: string }
      > = {};
      for (const proposal of finalProposals) {
        evidenceByProposalId[proposal.proposalId] = proposal.evidence;
      }
      for (const proposal of finalRelations) {
        evidenceByProposalId[proposal.proposalId] = proposal.evidence;
        relationLabelsByProposalId[proposal.proposalId] = {
          subjectLabel: proposal.subjectLabel,
          objectLabel: proposal.objectLabel,
        };
      }
      const reviewDraft = buildInlineJsonArtifact(
        CODEX_STRUCTURE_REVIEW_ARTIFACT_KIND,
        {
          proposalSetId: saved.proposalSetId,
          evidenceByProposalId,
          relationLabelsByProposalId,
          baseDetailProposals: finalBaseDetailProposals,
          phaseProposals: finalPhaseProposals,
          // 引き継ぎが関わらなかった解析では、保存する形を変えない。
          ...(carryoverNotice ? { carryover: carryoverNotice } : {}),
        } as unknown as Record<string, unknown>,
      );

      await narrativeExtractionFinishTask(
        {
          runId,
          projectId: request.projectId,
          taskId: claimedTask.taskId,
          attemptId: claimedTask.attemptId,
          leaseOwner: CODEX_STRUCTURE_LEASE_OWNER,
          outputJson: {
            proposalSetId: saved.proposalSetId,
            entityProposalCount: finalProposals.length,
            relationProposalCount: finalRelations.length,
            baseDetailProposalCount: finalBaseDetailProposals.length,
            phaseProposalCount: finalPhaseProposals.length,
            // 規則が関わらなかった抽出では、保存する出力を変えない。
            ...(correctionItems.length > 0 ||
            correctionRuleCounts.failed > 0 ||
            correctionRuleCounts.entryMissing > 0 ||
            correctionRuleCounts.resolveUnavailable > 0
              ? { correctionRules: correctionRuleCounts }
              : {}),
          },
          artifacts: [reviewDraft.artifactInput],
        },
        workspaceBinding,
      );
      rememberInlineJsonArtifact({
        runId,
        taskId: claimedTask.taskId,
        attemptId: claimedTask.attemptId,
        scope: artifactCacheScope(request),
        draft: reviewDraft,
      });

      const nativeRun = await getRun(runId, request.projectId);
      runStatus = nativeRun.run.status;
      taskCounts = {
        ...emptyCodexTaskCounts(),
        ...nativeRun.taskCounts,
      };
    } catch (error) {
      if (claim?.task) {
        try {
          await narrativeExtractionFailTask(
            {
              runId,
              projectId: request.projectId,
              taskId: claim.task.taskId,
              attemptId: claim.task.attemptId,
              leaseOwner: CODEX_STRUCTURE_LEASE_OWNER,
              errorMessage:
                error instanceof Error ? error.message : String(error),
              requeue: false,
            },
            workspaceBinding,
          );
        } catch {
          // Prefer original failure; fail-task is best-effort.
        }
      } else {
        try {
          await cancelRun(runId, request.projectId, workspaceBinding);
        } catch {
          // Prefer original failure; cancel is best-effort.
        }
      }
      throw error;
    }
  } else {
    finalProposals = proposals.map((proposal) => ({
      ...proposal,
      revisionId: proposal.revisionId ?? `test-rev-${proposal.proposalKey}`,
    }));
    finalRelations = relationProposals.map((proposal) => ({
      ...proposal,
      revisionId: proposal.revisionId ?? `test-rev-${proposal.proposalKey}`,
    }));
    finalBaseDetailProposals = phaseDetailDrafts.baseDetailProposals.map(
      (proposal) => ({
        ...proposal,
        revisionId: `test-rev-${proposal.proposalKey}`,
      }),
    );
    finalPhaseProposals = phaseDetailDrafts.phaseProposals.map((proposal) => ({
      ...proposal,
      revisionId: `test-rev-${proposal.proposalKey}`,
    }));
  }

  lastRunId = runId;

  const counts = recountProjection(
    finalProposals,
    finalRelations,
    finalBaseDetailProposals,
    finalPhaseProposals,
  );
  const analyzed: CodexStructureExtractionReviewProjection = {
    runId,
    projectId: request.projectId,
    workspacePath: request.workspacePath,
    openRevision: request.openRevision,
    proposalSetId,
    folderId: request.folderId,
    status: runStatus,
    coverage: {
      mode: "complete",
      documentCount: coverageDocumentCount,
      windowCount: coverageWindowCount,
      completedWindows: coverageWindowCount,
      gaps: [],
    },
    taskCounts,
    proposals: finalProposals,
    relationProposals: finalRelations,
    baseDetailProposals: finalBaseDetailProposals,
    phaseProposals: finalPhaseProposals,
    catalog: catalogSnapshot,
    existingRelations,
    ...(skippedRelationalTerms.length > 0 ? { skippedRelationalTerms } : {}),
    ...(foldedDismissedSurfaces.length > 0 ? { foldedDismissedSurfaces } : {}),
    ...(dismissalsUnavailable ? { dismissalsUnavailable: true as const } : {}),
    ...(identityCorrectionsUnavailable
      ? { identityCorrectionsUnavailable: true as const }
      : {}),
    ...(identityCorrectionRulesWithoutCatalogEntry > 0
      ? { identityCorrectionRulesWithoutCatalogEntry }
      : {}),
    ...(carryoverNotice ? { carryover: carryoverNotice } : {}),
    ...counts,
  };
  // 引き継ぎで写した提案は、保存した内容に置き換える。
  const projection = await withStoredCarriedProposals(
    analyzed,
    carriedProposalIds,
  );

  // Intentionally do not setProjection — Dialog publishes after generation checks.
  return refreshEntityBindSafety(projection);
}

/** 中身を直した提案の適用可否と安全の印を、今の中身で決め直す（関係の引き直しが読む）。 */
function withRefreshedEntityState(
  review: CodexEntityReviewProposal,
): CodexEntityReviewProposal {
  const payload = review.proposal.payload;
  const bindingKind = payload.binding.kind;
  const typeStatus = payload.typeResolution.status;
  const evidenceResolved = hasResolvedReviewEvidence(review.evidence);
  const blockedReason = !evidenceResolved
    ? BLOCKED_REASON_EVIDENCE_UNRESOLVED
    : bindingKind === "unresolved"
      ? review.blockedReason
      : bindingKind === "create-new" && typeStatus !== "resolved"
        ? "Codex Type が未解決です"
        : undefined;
  return {
    ...review,
    applicability:
      !evidenceResolved ||
      bindingKind === "unresolved" ||
      (bindingKind === "create-new" && typeStatus !== "resolved")
        ? "blocked"
        : "applicable",
    blockedReason,
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind,
      identityRuleExclusionApplied: review.identityRuleExclusionApplied,
      typeStatus,
      evidenceMethods: review.evidence.map((item) => item.method),
      hasExistingCandidates: bindingKind === "unresolved",
      hasProperNameMention: review.safety.explicitProperName,
      aliasesAllExplicit: payload.aliases.every(
        (alias) => alias.status === "explicit",
      ),
      hasRelationDeps: !review.safety.noRelationDeps,
    }),
  };
}

/**
 * 写した提案は、開き直した時と同じになるように、保存した内容から組み直す。
 * 組み直せなくても解析は失わない（手元の内容に印を付けたまま返す）。
 */
async function withStoredCarriedProposals(
  projection: CodexStructureExtractionReviewProjection,
  carriedProposalIds: ReadonlySet<string>,
): Promise<CodexStructureExtractionReviewProjection> {
  if (carriedProposalIds.size === 0) return projection;
  let stored: CodexStructureExtractionReviewProjection;
  try {
    stored = await getCodexStructureExtractionReview(
      projection.runId,
      {
        projectId: projection.projectId,
        workspacePath: projection.workspacePath ?? undefined,
        openRevision: projection.openRevision ?? undefined,
        folderId: projection.folderId ?? undefined,
      },
      { forceNative: true },
    );
  } catch {
    return projection;
  }
  const byId = new Map(
    stored.proposals.map((proposal) => [proposal.proposalId, proposal]),
  );
  const proposals = projection.proposals.map((proposal) => {
    const saved = carriedProposalIds.has(proposal.proposalId)
      ? byId.get(proposal.proposalId)
      : undefined;
    return saved ? { ...saved, carriedOver: true } : proposal;
  });
  return {
    ...projection,
    proposals,
    ...recountProjection(
      proposals,
      projection.relationProposals,
      projection.baseDetailProposals,
      projection.phaseProposals,
    ),
  };
}

export function getCodexStructureReview(): CodexStructureExtractionReviewProjection | null {
  return useCodexStructureExtractionStore.getState().projection;
}

export function getLastCodexStructureRunId(): string | null {
  return lastRunId;
}

function folderIdFromScopeJson(scopeJson: unknown): string | null {
  if (!scopeJson || typeof scopeJson !== "object") return null;
  const folderId = (scopeJson as Record<string, unknown>).folderId;
  return typeof folderId === "string" ? folderId : null;
}

function coverageFromRunJson(
  coverageJson: unknown,
): CodexStructureExtractionCoverage {
  if (!coverageJson || typeof coverageJson !== "object") return {};
  const record = coverageJson as Record<string, unknown>;
  return {
    mode: typeof record.mode === "string" ? record.mode : undefined,
    documentCount:
      typeof record.documentCount === "number"
        ? record.documentCount
        : undefined,
    windowCount:
      typeof record.windowCount === "number" ? record.windowCount : undefined,
    completedWindows:
      typeof record.completedWindows === "number"
        ? record.completedWindows
        : undefined,
    gaps: Array.isArray(record.gaps)
      ? (record.gaps as CodexStructureExtractionCoverage["gaps"])
      : undefined,
  };
}

function catalogFromSummaryJson(
  summaryJson: unknown,
): CodexStructureCatalogSnapshot | null {
  if (!summaryJson || typeof summaryJson !== "object") return null;
  const catalog = (summaryJson as Record<string, unknown>).catalog;
  if (!catalog || typeof catalog !== "object") return null;
  const record = catalog as Record<string, unknown>;
  const entities = Array.isArray(record.entities) ? record.entities : [];
  const types = Array.isArray(record.types) ? record.types : [];
  return {
    entities: entities as CodexStructureCatalogSnapshot["entities"],
    types: types as CodexStructureCatalogSnapshot["types"],
  };
}

function isEvidenceMethod(
  value: unknown,
): value is CodexReviewEvidenceQuote["method"] {
  return (
    value === "exact" ||
    value === "exact-with-context" ||
    value === "fragmented" ||
    value === "unknown"
  );
}

function parseEvidenceQuotes(
  value: unknown,
): readonly CodexReviewEvidenceQuote[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    if (
      typeof record.anchorId !== "string" ||
      typeof record.quote !== "string" ||
      typeof record.documentRef !== "string" ||
      !isEvidenceMethod(record.method)
    ) {
      return [];
    }
    const canonicalRange =
      record.canonicalRange &&
      typeof record.canonicalRange === "object" &&
      typeof (record.canonicalRange as Record<string, unknown>).start ===
        "number" &&
      typeof (record.canonicalRange as Record<string, unknown>).end === "number"
        ? {
            start: (record.canonicalRange as { start: number }).start,
            end: (record.canonicalRange as { end: number }).end,
          }
        : undefined;
    return [
      {
        anchorId: record.anchorId,
        quote: record.quote,
        documentRef: record.documentRef,
        sceneId:
          typeof record.sceneId === "string" ? record.sceneId : undefined,
        sceneTitle:
          typeof record.sceneTitle === "string" ? record.sceneTitle : undefined,
        method: record.method,
        blocked: record.blocked === true ? true : undefined,
        canonicalRange,
      },
    ];
  });
}

function isBindCodexEntityPayload(
  value: unknown,
): value is BindCodexEntityPayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.narrativeEntityId === "string" &&
    typeof record.canonicalName === "string" &&
    Array.isArray(record.aliases) &&
    record.binding !== null &&
    typeof record.binding === "object" &&
    record.typeResolution !== null &&
    typeof record.typeResolution === "object"
  );
}

function isRelationCreatePayload(
  value: unknown,
): value is CreateCodexRelationProposalPayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.subjectEntityId === "string" &&
    typeof record.objectEntityId === "string" &&
    record.relation !== null &&
    typeof record.relation === "object"
  );
}

function wrapBindProposal(
  proposalId: string,
  payload: BindCodexEntityPayload,
): BindCodexEntityProposal {
  if (payload.binding.kind === "create-new") {
    return createNewBindCodexEntityProposal(
      payload as BindCodexEntityPayload & {
        binding: Extract<
          BindCodexEntityPayload["binding"],
          { kind: "create-new" }
        >;
      },
      { proposalId },
    );
  }
  if (payload.binding.kind === "bind-existing") {
    return bindExistingCodexEntityProposal(
      payload as BindCodexEntityPayload & {
        binding: Extract<
          BindCodexEntityPayload["binding"],
          { kind: "bind-existing" }
        >;
      },
      { proposalId },
    );
  }
  return unresolvedBindCodexEntityProposal(
    payload as BindCodexEntityPayload & {
      binding: Extract<
        BindCodexEntityPayload["binding"],
        { kind: "unresolved" }
      >;
    },
    { proposalId },
  );
}

function inferCompiledOperationFromNativePayload(
  kind: string,
  payloadJson: Readonly<Record<string, unknown>>,
): CodexCompiledDomainOperation | null {
  if (kind === CODEX_RELATION_CREATE_PROPOSAL_KIND) {
    if (typeof payloadJson.relationId === "string") {
      return { kind: "codex.relation.create", payload: payloadJson };
    }
    return null;
  }
  if (kind !== CODEX_ENTITY_BIND_PROPOSAL_KIND) return null;
  if (
    typeof payloadJson.entryId === "string" &&
    typeof payloadJson.typeSlug === "string" &&
    typeof payloadJson.name === "string"
  ) {
    return { kind: "codex.entry.create", payload: payloadJson };
  }
  if (
    typeof payloadJson.entryId === "string" &&
    typeof payloadJson.baseVersion === "number" &&
    payloadJson.aliases &&
    typeof payloadJson.aliases === "object"
  ) {
    return { kind: "codex.entry.patch", payload: payloadJson };
  }
  if (
    typeof payloadJson.entryId === "string" &&
    typeof payloadJson.narrativeEntityId === "string" &&
    typeof payloadJson.baseVersion === "number"
  ) {
    return { kind: "codex.entity.bind-existing", payload: payloadJson };
  }
  return null;
}

function existingRelationsFromSummaryJson(
  summaryJson: unknown,
): readonly ExistingRelationCatalogRecord[] {
  if (!summaryJson || typeof summaryJson !== "object") return [];
  const raw = (summaryJson as Record<string, unknown>).existingRelations;
  return Array.isArray(raw) ? (raw as ExistingRelationCatalogRecord[]) : [];
}

function hasResolvedReviewEvidence(
  evidence: readonly CodexReviewEvidenceQuote[] | undefined,
): boolean {
  return Boolean(
    evidence &&
    evidence.length > 0 &&
    evidence.every(
      (row) =>
        row.documentRef.trim().length > 0 &&
        row.anchorId.trim().length > 0 &&
        row.quote.trim().length > 0 &&
        !row.blocked &&
        row.method !== "unknown",
    ),
  );
}

function assertReviewEvidenceComplete(args: {
  readonly runId: string;
  readonly proposals: readonly ReviewBundleProposal[];
  readonly evidenceByProposalId: ReadonlyMap<
    string,
    readonly CodexReviewEvidenceQuote[]
  >;
}): void {
  // Missing evidence is a review-only/blocked state. Do not turn a cold-start
  // restore of a legacy or partially emitted proposal set into a whole-run
  // failure; Apply eligibility is derived from this same predicate below.
  void args;
}

function parseCarryoverNotice(
  value: unknown,
): CodexStructureCarryoverNotice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const count = (key: "applied" | "skipped" | "failed") => {
    const found = record[key];
    return typeof found === "number" && Number.isInteger(found) && found >= 0
      ? found
      : null;
  };
  const applied = count("applied");
  const skipped = count("skipped");
  const failed = count("failed");
  if (applied === null || skipped === null || failed === null) return undefined;
  return {
    applied,
    skipped,
    failed,
    truncated: record.truncated === true,
    ...(record.unavailable === true ? { unavailable: true as const } : {}),
  };
}

function parseEvidenceArtifact(
  raw: CodexStructureReviewArtifactPayload | null,
): {
  readonly proposalSetId?: string;
  readonly evidenceByProposalId: ReadonlyMap<
    string,
    readonly CodexReviewEvidenceQuote[]
  >;
  readonly relationLabelsByProposalId: ReadonlyMap<
    string,
    { readonly subjectLabel: string; readonly objectLabel: string }
  >;
  readonly baseDetailProposals: readonly CodexBaseDetailReviewProposal[];
  readonly phaseProposals: readonly CodexPhaseReviewProposal[];
  readonly carryover?: CodexStructureCarryoverNotice;
} {
  const evidenceByProposalId = new Map<
    string,
    readonly CodexReviewEvidenceQuote[]
  >();
  const relationLabelsByProposalId = new Map<
    string,
    { readonly subjectLabel: string; readonly objectLabel: string }
  >();
  if (!raw) {
    return {
      evidenceByProposalId,
      relationLabelsByProposalId,
      baseDetailProposals: [],
      phaseProposals: [],
    };
  }
  if (
    raw.evidenceByProposalId &&
    typeof raw.evidenceByProposalId === "object"
  ) {
    for (const [proposalId, value] of Object.entries(
      raw.evidenceByProposalId,
    )) {
      evidenceByProposalId.set(proposalId, parseEvidenceQuotes(value));
    }
  }
  if (
    raw.relationLabelsByProposalId &&
    typeof raw.relationLabelsByProposalId === "object"
  ) {
    for (const [proposalId, value] of Object.entries(
      raw.relationLabelsByProposalId,
    )) {
      if (!value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      if (
        typeof record.subjectLabel === "string" &&
        typeof record.objectLabel === "string"
      ) {
        relationLabelsByProposalId.set(proposalId, {
          subjectLabel: record.subjectLabel,
          objectLabel: record.objectLabel,
        });
      }
    }
  }
  return {
    proposalSetId:
      typeof raw.proposalSetId === "string" ? raw.proposalSetId : undefined,
    carryover: parseCarryoverNotice(raw.carryover),
    evidenceByProposalId,
    relationLabelsByProposalId,
    baseDetailProposals: Array.isArray(raw.baseDetailProposals)
      ? raw.baseDetailProposals.filter(
          (proposal) =>
            proposal !== null &&
            typeof proposal === "object" &&
            typeof proposal.proposalId === "string" &&
            proposal.proposal !== null &&
            typeof proposal.proposal === "object",
        )
      : [],
    phaseProposals: Array.isArray(raw.phaseProposals)
      ? raw.phaseProposals.filter(
          (proposal) =>
            proposal !== null &&
            typeof proposal === "object" &&
            typeof proposal.proposalId === "string" &&
            proposal.proposal !== null &&
            typeof proposal.proposal === "object",
        )
      : [],
  };
}

function decisionAlreadySatisfied(
  native: ReviewBundleProposal | undefined,
): { readonly existingRelationRef?: string } | null {
  if (!native || native.status !== "deferred") return null;
  const decision = native.latestDecision;
  if (!decision) return null;
  if (decision.revisionId !== native.currentRevisionId) return null;
  if (decision.decisionJson?.reason !== "already-satisfied") return null;
  const ref = decision.decisionJson?.existingRelationRef;
  return {
    existingRelationRef: typeof ref === "string" ? ref : undefined,
  };
}

function applicationFromNative(
  native: ReviewBundleProposal,
): CodexEntityReviewProposal["application"] {
  const app = native.application;
  if (!app) return null;
  if (app.revisionId !== native.currentRevisionId) {
    throw new Error(
      `NEX_APPLICATION_REVISION_MISMATCH: proposal '${native.proposalId}' application revision '${app.revisionId}' != current '${native.currentRevisionId}'`,
    );
  }
  return {
    revisionId: app.revisionId,
    appliedEntityKind: app.appliedEntityKind,
    appliedEntityId: app.appliedEntityId,
  };
}

function assertProposalNotApplied(
  proposal: { readonly proposalId: string; readonly application?: unknown },
  action: string,
): void {
  if (proposal.application) {
    throw new Error(
      `NEX_PROPOSAL_ALREADY_APPLIED: cannot ${action} applied proposal '${proposal.proposalId}'`,
    );
  }
}

function assertRelationEditable(
  proposal: {
    readonly proposalId: string;
    readonly applicability: CodexRelationReviewProposal["applicability"];
    readonly application?: unknown;
  },
  action: string,
): void {
  assertProposalNotApplied(proposal, action);
  if (proposal.applicability === "already-satisfied") {
    throw new Error(
      `Cannot ${action} already-satisfied Relation ${proposal.proposalId}`,
    );
  }
}

function rebuildEntityFromNative(args: {
  readonly native: ReviewBundleProposal;
  readonly evidence: readonly CodexReviewEvidenceQuote[];
}): CodexEntityReviewProposal | null {
  const envelope = parseCodexReviewRevisionEnvelope(args.native.payloadJson);
  const reviewPayload = envelope
    ? envelope.reviewPayload
    : isBindCodexEntityPayload(args.native.payloadJson)
      ? args.native.payloadJson
      : null;
  if (!reviewPayload || !isBindCodexEntityPayload(reviewPayload)) {
    return null;
  }
  const proposal = wrapBindProposal(args.native.proposalId, reviewPayload);
  const evidence = args.evidence;
  const evidenceResolved = hasResolvedReviewEvidence(evidence);
  const safety = buildCodexEntityProposalSafetyFlags({
    bindingKind: proposal.payload.binding.kind,
    identityRuleExclusionApplied: args.native.identityRuleExclusionApplied,
    typeStatus: proposal.payload.typeResolution.status,
    evidenceMethods: evidence.map((row) => row.method),
    hasExistingCandidates: proposal.payload.binding.kind !== "create-new",
    hasProperNameMention: true,
    aliasesAllExplicit: proposal.payload.aliases.every(
      (alias) => alias.status === "explicit",
    ),
  });
  const typeResolved = proposal.payload.typeResolution.status === "resolved";
  const applicability =
    !evidenceResolved ||
    proposal.payload.binding.kind === "unresolved" ||
    (proposal.payload.binding.kind === "create-new" && !typeResolved)
      ? ("blocked" as const)
      : ("applicable" as const);
  const compiledOperation =
    envelope?.compiledOperation ??
    (!isBindCodexEntityPayload(args.native.payloadJson)
      ? inferCompiledOperationFromNativePayload(
          args.native.kind,
          args.native.payloadJson,
        )
      : null);
  return {
    proposalId: args.native.proposalId,
    revisionId: args.native.currentRevisionId,
    reconciliationEnvelopeDigest: args.native.reconciliationEnvelopeDigest,
    proposalKey: args.native.proposalKey,
    status: args.native.status,
    applicability,
    displayTitle: proposal.payload.canonicalName,
    originSurface: args.native.identityOriginSurface,
    proposal,
    evidence,
    safety,
    blockedReason:
      applicability === "blocked"
        ? !evidenceResolved
          ? BLOCKED_REASON_EVIDENCE_UNRESOLVED
          : proposal.payload.binding.kind === "unresolved"
            ? "Binding が未解決です"
            : "Codex Type が未解決です"
        : undefined,
    compiledOperation,
    application: applicationFromNative(args.native),
    ...bindDecisionMarksFromNative(args.native),
    ...(args.native.identityRuleChanged === true
      ? { learnedRuleChanged: true }
      : {}),
    identityRuleExcluded: args.native.identityRuleExcluded,
    identityRuleExclusionApplied: args.native.identityRuleExclusionApplied,
    ...(args.native.identityRuleBound === true
      ? { learnedRuleBound: true }
      : {}),
  };
}

/**
 * 開き直した時に、覚えた規則が食い違う表記の提案へ印を付ける。解析の時と同じ入力（表記と、根拠の
 * 場面）で規則を読み直す。まだ決めていない提案だけを読み、読み取りが失敗しても開き直しは止めない。
 */
async function markLearnedRuleConflicts(
  projectId: string,
  proposals: readonly CodexEntityReviewProposal[],
): Promise<CodexEntityReviewProposal[]> {
  const targets = proposals.filter(
    (proposal) =>
      !proposal.application &&
      (proposal.status === "unreviewed" ||
        proposal.status === "deferred" ||
        proposal.status === "held"),
  );
  if (targets.length === 0) return [...proposals];
  const inputs = targets.map((proposal) => ({
    surface: proposal.displayTitle,
    sceneIds: [
      ...new Set(
        proposal.evidence.flatMap(({ sceneId }) => (sceneId ? [sceneId] : [])),
      ),
    ],
  }));
  const conflicted = new Set<string>();
  try {
    // 読み取りの IPC は 1 回 2,000 表記まで（ipcContract.ts）。
    for (let at = 0; at < inputs.length; at += 2_000) {
      const batch = await resolveIdentityCorrectionSurfaces(
        projectId,
        inputs.slice(at, at + 2_000),
      );
      batch.resolutions.forEach((resolution, offset) => {
        if (summarizeRuleOutcome(resolution.byScene)?.kind === "conflict") {
          conflicted.add(targets[at + offset]!.proposalId);
        }
      });
    }
  } catch {
    return [...proposals];
  }
  return proposals.map((proposal) =>
    conflicted.has(proposal.proposalId)
      ? { ...proposal, learnedRuleConflict: true }
      : proposal,
  );
}

/** decision の記録（decisionJson）から、一括で通した印と、承認前へ戻された印を復元する。 */
function bindDecisionMarksFromNative(
  native: ReviewBundleProposal,
): Pick<
  CodexEntityReviewProposal,
  "bulkApprovedExactBind" | "staleBind" | "staleBindCause"
> {
  const decision = native.latestDecision;
  if (!decision || decision.revisionId !== native.currentRevisionId) {
    return {};
  }
  const json = decision.decisionJson;
  return {
    ...(native.status === "approved" &&
    json?.source === BULK_EXACT_BIND_DECISION_SOURCE
      ? { bulkApprovedExactBind: true }
      : {}),
    ...(native.status === "deferred" &&
    json?.reason === STALE_BIND_DECISION_REASON
      ? {
          staleBind: true,
          ...(typeof json.cause === "string"
            ? { staleBindCause: json.cause }
            : {}),
        }
      : {}),
  };
}

function rebuildRelationFromNative(args: {
  readonly native: ReviewBundleProposal;
  readonly evidence: readonly CodexReviewEvidenceQuote[];
  readonly labels?: {
    readonly subjectLabel: string;
    readonly objectLabel: string;
  };
  readonly dependencies: readonly {
    readonly kind: string;
    readonly proposalId: string;
  }[];
  readonly entityTitles: ReadonlyMap<string, string>;
}): CodexRelationReviewProposal | null {
  const envelope = parseCodexReviewRevisionEnvelope(args.native.payloadJson);
  const reviewPayload = envelope
    ? envelope.reviewPayload
    : isRelationCreatePayload(args.native.payloadJson)
      ? args.native.payloadJson
      : null;
  if (!reviewPayload || !isRelationCreatePayload(reviewPayload)) {
    return null;
  }
  const satisfied = decisionAlreadySatisfied(args.native);
  const evidenceResolved = hasResolvedReviewEvidence(args.evidence);
  // Prefer live Entity titles (covers rename / endpoint swap). Artifact labels
  // are fallback for endpoints not present in the entity title map.
  const subjectLabel =
    args.entityTitles.get(reviewPayload.subjectEntityId) ??
    args.labels?.subjectLabel ??
    reviewPayload.subjectEntityId;
  const objectLabel =
    args.entityTitles.get(reviewPayload.objectEntityId) ??
    args.labels?.objectLabel ??
    reviewPayload.objectEntityId;
  const proposal: CreateCodexRelationProposal = {
    proposalId: args.native.proposalId,
    kind: CODEX_RELATION_CREATE_PROPOSAL_KIND,
    target: { kind: "new", logicalRef: args.native.proposalKey },
    payload: reviewPayload,
    dependencies: args.dependencies.map((dep) => ({
      kind: "requires-resolution" as const,
      proposalId: dep.proposalId,
    })),
  };
  const compiledOperation =
    envelope?.compiledOperation ??
    (!isRelationCreatePayload(args.native.payloadJson)
      ? inferCompiledOperationFromNativePayload(
          args.native.kind,
          args.native.payloadJson,
        )
      : null);
  return {
    proposalId: args.native.proposalId,
    revisionId: args.native.currentRevisionId,
    reconciliationEnvelopeDigest: args.native.reconciliationEnvelopeDigest,
    proposalKey: args.native.proposalKey,
    status: args.native.status,
    applicability: satisfied
      ? "already-satisfied"
      : evidenceResolved
        ? "applicable"
        : "blocked",
    displayTitle: `${subjectLabel} → ${reviewPayload.relation.forwardLabel} → ${objectLabel}`,
    proposal,
    evidence: args.evidence,
    subjectLabel,
    objectLabel,
    existingRelationRef: satisfied?.existingRelationRef,
    blockedReason: satisfied
      ? BLOCKED_REASON_RELATION_EXISTS
      : evidenceResolved
        ? undefined
        : BLOCKED_REASON_EVIDENCE_UNRESOLVED,
    compiledOperation,
    application: applicationFromNative(args.native),
  };
}

function isPersistedBaseDetailPayload(
  value: unknown,
): value is SetCodexBaseDetailPayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.narrativeEntityId === "string" &&
    typeof record.definitionRef === "string" &&
    typeof record.facetKey === "string" &&
    record.value !== null &&
    typeof record.value === "object" &&
    (record.temporalEligibility === "timeless" ||
      record.temporalEligibility === "corpus-initial")
  );
}

function isPersistedPhasePayload(
  value: unknown,
): value is BindCodexPhasePayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.narrativeEntityId === "string" &&
    typeof record.anchorDocumentRef === "string" &&
    record.binding !== null &&
    typeof record.binding === "object" &&
    record.summaryOverride !== null &&
    typeof record.summaryOverride === "object" &&
    Array.isArray(record.detailOverrides)
  );
}

function rebuildBaseDetailFromNative(args: {
  readonly native: ReviewBundleProposal;
  readonly metadata: CodexBaseDetailReviewProposal | undefined;
}): CodexBaseDetailReviewProposal | null {
  if (!args.metadata || args.metadata.proposalId !== args.native.proposalId) {
    return null;
  }
  const envelope = parseCodexReviewRevisionEnvelope(args.native.payloadJson);
  if (!envelope || !isPersistedBaseDetailPayload(envelope.reviewPayload)) {
    return null;
  }
  const evidenceResolved = hasResolvedReviewEvidence(args.metadata.evidence);
  return {
    ...args.metadata,
    proposalId: args.native.proposalId,
    revisionId: args.native.currentRevisionId,
    reconciliationEnvelopeDigest: args.native.reconciliationEnvelopeDigest,
    proposalKey: args.native.proposalKey,
    status: args.native.status,
    applicability: evidenceResolved ? args.metadata.applicability : "blocked",
    blockedReason: evidenceResolved
      ? args.metadata.blockedReason
      : BLOCKED_REASON_EVIDENCE_UNRESOLVED,
    proposal: {
      ...args.metadata.proposal,
      proposalId: args.native.proposalId,
      kind: CODEX_BASE_DETAIL_SET_PROPOSAL_KIND,
      payload: envelope.reviewPayload,
    },
    application: applicationFromNative(args.native),
  };
}

function rebuildPhaseFromNative(args: {
  readonly native: ReviewBundleProposal;
  readonly metadata: CodexPhaseReviewProposal | undefined;
}): CodexPhaseReviewProposal | null {
  if (!args.metadata || args.metadata.proposalId !== args.native.proposalId) {
    return null;
  }
  const envelope = parseCodexReviewRevisionEnvelope(args.native.payloadJson);
  if (!envelope || !isPersistedPhasePayload(envelope.reviewPayload)) {
    return null;
  }
  const evidenceResolved = hasResolvedReviewEvidence(args.metadata.evidence);
  return {
    ...args.metadata,
    proposalId: args.native.proposalId,
    revisionId: args.native.currentRevisionId,
    reconciliationEnvelopeDigest: args.native.reconciliationEnvelopeDigest,
    proposalKey: args.native.proposalKey,
    status: args.native.status,
    applicability: evidenceResolved ? args.metadata.applicability : "blocked",
    blockedReason: evidenceResolved
      ? args.metadata.blockedReason
      : BLOCKED_REASON_EVIDENCE_UNRESOLVED,
    proposal: {
      ...args.metadata.proposal,
      proposalId: args.native.proposalId,
      kind: CODEX_PHASE_BIND_PROPOSAL_KIND,
      payload: envelope.reviewPayload,
    },
    application: applicationFromNative(args.native),
  };
}

/**
 * Build a review projection from Native without publishing to the store.
 * Callers (Dialog) must setProjection only after generation/folder authority checks.
 */
export async function getCodexStructureExtractionReview(
  runId: string,
  scope?: {
    readonly projectId: string;
    readonly workspacePath?: string;
    readonly openRevision?: number;
    readonly folderId?: string;
  },
  options?: {
    /** When true, ignore warm Store and rebuild from Native review bundle. */
    readonly forceNative?: boolean;
  },
): Promise<CodexStructureExtractionReviewProjection> {
  const current = useCodexStructureExtractionStore.getState().projection;
  if (current && current.runId === runId && !options?.forceNative) {
    if (scope && current.projectId !== scope.projectId) {
      throw new Error(
        "Codex structure extraction run belongs to another project",
      );
    }
    if (
      scope?.workspacePath !== undefined &&
      current.workspacePath !== null &&
      current.workspacePath !== scope.workspacePath
    ) {
      throw new Error(
        "Codex structure extraction run belongs to another workspace",
      );
    }
    if (
      scope?.openRevision !== undefined &&
      current.openRevision !== null &&
      current.openRevision !== scope.openRevision
    ) {
      throw new Error(
        "Codex structure extraction run belongs to another workspace revision",
      );
    }
    if (
      scope?.folderId !== undefined &&
      current.folderId != null &&
      current.folderId !== scope.folderId
    ) {
      throw new Error(
        "Codex structure extraction run belongs to another folder",
      );
    }
    return current;
  }

  if (!scope) {
    throw new Error(
      `Codex structure extraction review not loaded for run ${runId}`,
    );
  }

  const runProjection = await getRun(runId, scope.projectId);
  if (
    runProjection.run.surfacePathId !== CODEX_STRUCTURE_EXTRACT_SURFACE_PATH
  ) {
    throw new Error("Run is not a codex structure extraction surface");
  }
  const runFolderId = folderIdFromScopeJson(runProjection.run.scopeJson);
  if (
    scope.folderId !== undefined &&
    runFolderId !== null &&
    runFolderId !== scope.folderId
  ) {
    throw new Error(
      `Codex structure extraction run folder mismatch: expected ${scope.folderId}, got ${runFolderId}`,
    );
  }

  let bundle;
  try {
    bundle = await hydrateInlineArtifactsFromNative({
      runId,
      scope: artifactCacheScope(scope),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to restore codex structure extraction review from Native: ${message}`,
      { cause: error },
    );
  }

  if (!bundle.proposalSet) {
    throw new Error(
      `Codex structure extraction run ${runId} has no Native proposal set`,
    );
  }

  const artifactPayload =
    await loadInlineJsonArtifact<CodexStructureReviewArtifactPayload>(
      runId,
      CODEX_STRUCTURE_REVIEW_ARTIFACT_KIND,
      {
        scope: artifactCacheScope(scope),
        requireNativeConfirmation: true,
      },
    );
  if (!artifactPayload) {
    throw new Error(
      `Codex structure extraction run ${runId} missing review-projection artifact`,
    );
  }
  const artifact = parseEvidenceArtifact(artifactPayload);
  if (!artifact.proposalSetId) {
    throw new Error(
      `Codex structure extraction run ${runId} review artifact missing proposalSetId`,
    );
  }
  if (artifact.proposalSetId !== bundle.proposalSet.proposalSetId) {
    throw new Error(
      `Codex structure extraction run ${runId} review artifact proposalSetId mismatch`,
    );
  }

  const depsByRelationId = relationDependenciesFromSummaryJson(
    bundle.proposalSet.summaryJson,
  );
  const catalog = catalogFromSummaryJson(bundle.proposalSet.summaryJson);
  const existingRelations = existingRelationsFromSummaryJson(
    bundle.proposalSet.summaryJson,
  );

  const entityNatives = bundle.proposals.filter(
    (row) => row.kind === CODEX_ENTITY_BIND_PROPOSAL_KIND,
  );
  const relationNatives = bundle.proposals.filter(
    (row) => row.kind === CODEX_RELATION_CREATE_PROPOSAL_KIND,
  );
  const baseDetailNatives = bundle.proposals.filter(
    (row) => row.kind === CODEX_BASE_DETAIL_SET_PROPOSAL_KIND,
  );
  const phaseNatives = bundle.proposals.filter(
    (row) => row.kind === CODEX_PHASE_BIND_PROPOSAL_KIND,
  );

  assertReviewEvidenceComplete({
    runId,
    proposals: [...entityNatives, ...relationNatives],
    evidenceByProposalId: artifact.evidenceByProposalId,
  });

  const proposals = await markLearnedRuleConflicts(
    scope.projectId,
    entityNatives.flatMap((native) => {
      const row = rebuildEntityFromNative({
        native,
        evidence: artifact.evidenceByProposalId.get(native.proposalId) ?? [],
      });
      return row ? [row] : [];
    }),
  );
  if (proposals.length === 0 && entityNatives.length > 0) {
    throw new Error(
      `Codex structure extraction run ${runId} missing review payloads for entities`,
    );
  }

  const entityTitles = new Map(
    proposals.map((row) => [
      row.proposal.payload.narrativeEntityId,
      row.displayTitle,
    ]),
  );

  const rebuiltRelations = relationNatives.flatMap((native) => {
    const row = rebuildRelationFromNative({
      native,
      evidence: artifact.evidenceByProposalId.get(native.proposalId) ?? [],
      labels: artifact.relationLabelsByProposalId.get(native.proposalId),
      dependencies: depsByRelationId.get(native.proposalId) ?? [],
      entityTitles,
    });
    return row ? [row] : [];
  });
  if (rebuiltRelations.length === 0 && relationNatives.length > 0) {
    throw new Error(
      `Codex structure extraction run ${runId} missing review payloads for relations`,
    );
  }

  // Native "already-satisfied" decisions are terminal and authoritative — a
  // rematch that cannot re-derive the semantic match (e.g. entity bindings
  // still pending approval) must not silently flip the row back to
  // blocked/applicable.
  const nativeAlreadySatisfiedRefById = new Map<string, string | undefined>();
  for (const native of relationNatives) {
    const satisfied = decisionAlreadySatisfied(native);
    if (satisfied) {
      nativeAlreadySatisfiedRefById.set(
        native.proposalId,
        satisfied.existingRelationRef,
      );
    }
  }

  const relationProposals = rematchCodexRelationProposals({
    entities: proposals,
    relations: rebuiltRelations,
    projectId: scope.projectId,
    existingRelations,
    catalog,
  }).map((relation) => {
    if (
      relation.applicability !== "already-satisfied" &&
      !hasResolvedReviewEvidence(
        artifact.evidenceByProposalId.get(relation.proposalId),
      )
    ) {
      return {
        ...relation,
        applicability: "blocked" as const,
        blockedReason: BLOCKED_REASON_EVIDENCE_UNRESOLVED,
        status:
          relation.status === "approved"
            ? ("unreviewed" as const)
            : relation.status,
        compiledOperation: null,
      };
    }
    if (
      relation.applicability === "already-satisfied" ||
      !nativeAlreadySatisfiedRefById.has(relation.proposalId)
    ) {
      return relation;
    }
    return {
      ...relation,
      applicability: "already-satisfied" as const,
      existingRelationRef: nativeAlreadySatisfiedRefById.get(
        relation.proposalId,
      ),
      blockedReason: BLOCKED_REASON_RELATION_EXISTS,
      status: "unreviewed" as const,
      compiledOperation: null,
    };
  });

  const baseDetailMetadataById = new Map(
    artifact.baseDetailProposals.map((proposal) => [
      proposal.proposalId,
      proposal,
    ]),
  );
  const phaseMetadataById = new Map(
    artifact.phaseProposals.map((proposal) => [proposal.proposalId, proposal]),
  );
  const baseDetailProposals = baseDetailNatives.flatMap((native) => {
    const proposal = rebuildBaseDetailFromNative({
      native,
      metadata: baseDetailMetadataById.get(native.proposalId),
    });
    return proposal ? [proposal] : [];
  });
  const phaseProposals = phaseNatives.flatMap((native) => {
    const proposal = rebuildPhaseFromNative({
      native,
      metadata: phaseMetadataById.get(native.proposalId),
    });
    return proposal ? [proposal] : [];
  });
  if (baseDetailProposals.length !== baseDetailNatives.length) {
    throw new Error(
      `Codex structure extraction run ${runId} missing review metadata or payloads for Base Detail proposals`,
    );
  }
  if (phaseProposals.length !== phaseNatives.length) {
    throw new Error(
      `Codex structure extraction run ${runId} missing review metadata or payloads for Phase proposals`,
    );
  }
  const counts = recountProjection(
    proposals,
    relationProposals,
    baseDetailProposals,
    phaseProposals,
  );
  const projection: CodexStructureExtractionReviewProjection = {
    ...(artifact.carryover ? { carryover: artifact.carryover } : {}),
    runId,
    projectId: scope.projectId,
    workspacePath: scope.workspacePath ?? null,
    openRevision: scope.openRevision ?? null,
    proposalSetId: artifact.proposalSetId ?? bundle.proposalSet.proposalSetId,
    folderId: runFolderId ?? scope.folderId ?? null,
    status: runProjection.run.status,
    coverage: coverageFromRunJson(runProjection.run.coverageJson),
    taskCounts: runProjection.taskCounts,
    proposals,
    relationProposals,
    baseDetailProposals,
    phaseProposals,
    catalog,
    existingRelations,
    ...counts,
  };

  lastRunId = runId;
  // Intentionally do not setProjection — Dialog publishes after generation checks.
  return refreshEntityBindSafety(projection);
}

/**
 * Restore the newest resumable Codex structure extraction review for a dialog scope.
 * Soft-fails (returns null) when Native ledger has no matching run.
 * Does not publish to the store.
 */
export async function restoreCodexStructureExtractionReview(scope: {
  readonly projectId: string;
  readonly workspacePath: string;
  readonly openRevision: number;
  readonly folderId: string;
}): Promise<CodexStructureExtractionReviewProjection | null> {
  const current = useCodexStructureExtractionStore.getState().projection;
  if (
    current &&
    current.projectId === scope.projectId &&
    current.workspacePath === scope.workspacePath &&
    current.openRevision === scope.openRevision &&
    current.folderId === scope.folderId
  ) {
    return current;
  }

  // 直近の解析を開く（全件を拒否した解析も含む）。読めない時は開き直せる解析の一覧に戻る。
  try {
    const source = await narrativeExtractionCodexCarryoverSource(
      { projectId: scope.projectId, folderId: scope.folderId },
      await captureNarrativeExtractionWorkspaceBinding(scope.workspacePath),
    );
    if (source.latestRunId) {
      return markCarriedOverProposals(
        await getCodexStructureExtractionReview(source.latestRunId, scope),
        source,
      );
    }
  } catch {
    // 下の経路で探す。
  }

  try {
    const resumable = await listResumableRuns({
      projectId: scope.projectId,
      surfacePathId: CODEX_STRUCTURE_EXTRACT_SURFACE_PATH,
      limit: 8,
    });
    for (const candidate of resumable) {
      const candidateFolder = folderIdFromScopeJson(candidate.run.scopeJson);
      if (candidateFolder !== null && candidateFolder !== scope.folderId) {
        continue;
      }
      try {
        return await getCodexStructureExtractionReview(
          candidate.run.runId,
          scope,
        );
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Apply の前に、承認を承認前へ戻して Apply から外した提案（承認し直しが要る）。 */
export interface ApplyExcludedEntityApproval {
  readonly proposalId: string;
  readonly displayTitle: string;
  /**
   * `stale-version`：承認で固定した版と今の Codex の版が違う（結び先が編集された）。
   * `target-missing`：結び先の Entry が今の Codex に無い。
   * `dependent-added`：一括で通した後に、この実体に依存する関係・Phase・Base Detail が付いた。
   * `no-longer-exact`：一括で通した結び付けが、今の Codex では完全一致の条件を満たさない。
   */
  readonly reason:
    | "stale-version"
    | "target-missing"
    | "dependent-added"
    | "no-longer-exact";
}

export interface ApplyCodexStructureExtractionInput {
  readonly projectId: string;
  readonly entries: readonly {
    readonly id: string;
    readonly version: number;
    readonly aliases: string | null;
    readonly type: string;
    /** あれば、一括で通した結び付けを Apply の直前に今の名前で再検査する。 */
    readonly name?: string | null;
    /** あれば、作者が足すと決めた別名を Apply の直前に除外語でも再検査する（打ち手 1）。 */
    readonly excludedAliases?: string | null;
  }[];
  /** Apply から外した提案があれば、Apply の前に呼ぶ（画面で報告する）。 */
  readonly onEntityApprovalsExcluded?: (
    excluded: readonly ApplyExcludedEntityApproval[],
  ) => void;
  /** Map KnowledgeTypeRef → type slug used by codex.entry.create. */
  readonly resolveTypeSlug?: (typeRef: string) => string;
  /** Map Detail definitionRef → concrete definition id. */
  readonly resolveDefinitionId?: (definitionRef: string) => string;
  /** Encode Base Detail projected value to storage string. */
  readonly encodeBaseValue?: (value: ProjectedDetailValue) => string | null;
  /** Encode Phase Detail write to storage string (undefined = skip). */
  readonly encodePhaseWrite?: (
    definitionId: string,
    write: PhaseDetailWrite,
  ) => string | null | undefined;
  /** Resolve document ref → tree node id for Phase create. */
  readonly resolveAnchorNodeId?: (documentRef: string) => string | null;
  /** Existing phase override rows keyed by phase catalog ref / id. */
  readonly existingPhaseOverrides?: ReadonlyMap<
    string,
    readonly { readonly definitionId: string; readonly value: string | null }[]
  >;
  /** Existing Base Detail OCC versions keyed by `${entryId}:${definitionId}`. */
  readonly existingBaseDetailVersions?: ReadonlyMap<string, number>;
}

function defaultEncodeProjectedValue(
  value: ProjectedDetailValue,
): string | null {
  if (value.kind === "clear") return null;
  if (value.kind === "text") return value.text;
  if (value.kind === "enum") return value.optionRef;
  if (value.kind === "entity") return value.entityId;
  return null;
}

function defaultEncodePhaseWrite(
  _definitionId: string,
  write: PhaseDetailWrite,
): string | null | undefined {
  if (write.kind === "inherit") return undefined;
  if (write.kind === "clear") return null;
  return defaultEncodeProjectedValue(write.value);
}

/**
 * 実体の op のうち bind-existing を、同じ Entry に向く patch より先に並べる（安定な並べ替え）。
 * 順序は commit の適用順だけに効き、各 op の payload（revision の digest と照合される）は変えない。
 */
export function orderBindExistingBeforePatch<
  T extends { readonly operation: CodexDomainOperationV1 },
>(operations: readonly T[]): T[] {
  const rank = (item: T) =>
    item.operation.kind === "codex.entity.bind-existing" ? 0 : 1;
  return operations
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

/**
 * Compile approved Bind + Relation + Base Detail + Phase proposals and apply
 * via codexCommitCoordinator (entity bindings first, then Phase/Detail via CommitMap).
 * Prefer operation payloads locked at approve time (`compiledOperation`) so Native
 * revision digests match Apply operations.
 */
/**
 * 承認済みの結び付け・patch のうち、Apply の commit が丸ごと失敗する（NEX_CODEX_VERSION_MISMATCH）
 * ものと、一括で通した後に条件が変わったものを、Apply の前に外す。外したものは Native の decision を
 * deferred（decisionJson.reason = stale-bind）に戻し、store でも承認前（保留）にして、作者が今の版で
 * 承認し直せるようにする。op の組み直しはしない（commit は承認時に固定した revision の payload と
 * 照合するので、組み直した op は拒否される）。関係は、実体が承認でなくなるので後続の再評価が止める。
 */
async function excludeStaleEntityApprovals(
  projection: CodexStructureExtractionReviewProjection,
  input: ApplyCodexStructureExtractionInput,
  writeScope: ReviewWriteScope,
): Promise<{
  readonly projection: CodexStructureExtractionReviewProjection;
  readonly excluded: readonly ApplyExcludedEntityApproval[];
  /** 外す途中の失敗。済んだ分（`excluded`）は報告してから投げ直す。 */
  readonly failure?: unknown;
}> {
  const entries = input.entries;
  const named =
    entries.length > 0 && entries.every((entry) => entry.name !== undefined)
      ? entries.map((entry) => ({
          id: entry.id,
          name: entry.name ?? null,
          aliases: entry.aliases,
          type: entry.type,
          version: entry.version,
        }))
      : null;
  const withDependents = entitiesWithDependents(projection);
  const excluded: ApplyExcludedEntityApproval[] = [];

  for (const review of projection.proposals) {
    if (
      review.applicability !== "applicable" ||
      review.status !== "approved" ||
      !review.revisionId ||
      review.application
    ) {
      continue;
    }
    const operation = review.compiledOperation;
    const entryId =
      operation &&
      (operation.kind === "codex.entity.bind-existing" ||
        operation.kind === "codex.entry.patch") &&
      typeof operation.payload.entryId === "string"
        ? operation.payload.entryId
        : null;
    if (!operation || !entryId) continue;

    let reason: ApplyExcludedEntityApproval["reason"] | null = null;
    // 今の Codex の一覧が空のときは「読めていない」可能性があり、削除とは判断しない。
    if (entries.length > 0) {
      const live = entries.find((entry) => entry.id === entryId);
      if (!live) reason = "target-missing";
      else if (operation.payload.baseVersion !== live.version) {
        reason = "stale-version";
      }
    }
    if (!reason && review.bulkApprovedExactBind) {
      if (withDependents.has(review.proposal.payload.narrativeEntityId)) {
        reason = "dependent-added";
      } else if (
        named &&
        !recheckExactBindAgainstEntries(
          review.proposal.payload,
          projection.catalog,
          named,
        ).ok
      ) {
        reason = "no-longer-exact";
      }
    }
    if (!reason) continue;
    excluded.push({
      proposalId: review.proposalId,
      displayTitle: review.displayTitle,
      reason,
    });
  }
  if (excluded.length === 0) return { projection, excluded };

  const scope = captureReviewEditScope(projection);
  // 1 件ずつ、その提案の編集キューの中で Native → store の順に進める（カードの承認・拒否と
  // 競合しない）。キューの中で最新の状態を読み直し、作者が先に承認し直し・拒否したものは外さない。
  // 途中で失敗しても、済んだ分は Native と store が揃い、報告できるよう `failure` に分けて返す。
  const done: ApplyExcludedEntityApproval[] = [];
  const revisionAtCheck = new Map(
    projection.proposals.map(
      (row) => [row.proposalId, row.revisionId] as const,
    ),
  );
  let failure: unknown = null;
  for (const item of excluded) {
    try {
      const applied = await enqueueProposalEdit(item.proposalId, async () => {
        const current = useCodexStructureExtractionStore
          .getState()
          .projection?.proposals.find(
            (row) => row.proposalId === item.proposalId,
          );
        // 待っている間に作者が拒否・承認し直した（revision が進んだ）提案は外さない。
        if (
          !current ||
          current.status !== "approved" ||
          current.application ||
          !current.revisionId ||
          current.revisionId !== revisionAtCheck.get(item.proposalId)
        ) {
          return false;
        }
        if (!writeScope.isCurrent()) return false;
        try {
          await appendHumanDecision({
            runId: projection.runId,
            projectId: projection.projectId,
            proposalId: current.proposalId,
            revisionId: current.revisionId,
            decision: "deferred",
            decisionJson: {
              reason: STALE_BIND_DECISION_REASON,
              cause: item.reason,
            },
            createdBy: "codex-structure-extract-dialog",
          });
        } catch (error) {
          await resyncReviewAfterEditFailure(scope);
          throw error;
        }
        if (!writeScope.isCurrent()) return true;
        const latest =
          useCodexStructureExtractionStore.getState().projection ?? projection;
        const proposals = latest.proposals.map((row) =>
          row.proposalId === item.proposalId
            ? {
                ...row,
                status: "deferred" as const,
                compiledOperation: null,
                bulkApprovedExactBind: false,
                staleBind: true,
                staleBindCause: item.reason,
                carriedOver: false,
              }
            : row,
        );
        useCodexStructureExtractionStore.getState().setProjection({
          ...latest,
          proposals,
          ...recountProjection(
            proposals,
            latest.relationProposals,
            latest.baseDetailProposals,
            latest.phaseProposals,
          ),
        });
        return true;
      });
      if (applied) done.push(item);
    } catch (error) {
      failure = error;
      break;
    }
  }
  return {
    // 作業場が替わった後の store は、別の作業場の projection か空でありうるので読まない。
    projection: writeScope.isCurrent()
      ? useCodexStructureExtractionStore.getState().projection!
      : projection,
    excluded: done,
    failure,
  };
}

/**
 * Apply の前に、commit が丸ごと失敗する組と、作者が足すと決めた別名の条件の外れを止める
 * （打ち手 1、§14 の T1-4）。decision は書かない。同じ Entry に向く patch が 2 件以上だと、
 * 2 件目は承認時の同じ別名から組まれているので追加のみの検査（NEX_CODEX_PATCH_ALIASES_REMOVAL）
 * か版の検査で落ちる（Rust の試験で固定）。AI の明示の別名・要約の fill による patch にも効く。
 */
function assertApplyHasNoBlockedEntityOperations(
  projection: CodexStructureExtractionReviewProjection,
  approvedEntities: readonly CodexEntityReviewProposal[],
  operations: readonly {
    readonly operation: CodexDomainOperationV1;
    readonly proposalId: string;
  }[],
  input: ApplyCodexStructureExtractionInput,
): void {
  const patchesByEntry = new Map<string, string[]>();
  for (const item of operations) {
    if (item.operation.kind !== "codex.entry.patch") continue;
    const entryId = (item.operation.payload as { entryId?: unknown }).entryId;
    if (typeof entryId !== "string") continue;
    patchesByEntry.set(entryId, [
      ...(patchesByEntry.get(entryId) ?? []),
      item.proposalId,
    ]);
  }
  const titleOf = (proposalId: string) =>
    projection.proposals.find((row) => row.proposalId === proposalId)
      ?.displayTitle ?? proposalId;
  const duplicated = [...patchesByEntry.values()].filter(
    (ids) => ids.length > 1,
  );
  if (duplicated.length > 0) {
    throw new CodexStructureApplyBlockedError(
      "same-entry-patch",
      duplicated.flat().map(titleOf),
    );
  }
  const failing = approvedEntities.filter(
    (review) =>
      hasSurfaceAlias(review.proposal.payload) &&
      !surfaceAliasVerdictForReview(review, projection, input.entries, {
        sameEntry: false,
      }).ok,
  );
  if (failing.length > 0) {
    throw new CodexStructureApplyBlockedError(
      "surface-alias",
      failing.map((review) => review.displayTitle),
    );
  }
}

/** 適用した件数を返す。待つ間に作業場が替わって commit しなかった時は `null`。 */
export async function applyCodexStructureExtractionReview(
  input: ApplyCodexStructureExtractionInput,
): Promise<number | null> {
  const writeScope = captureReviewWriteScope();
  const initialProjection =
    useCodexStructureExtractionStore.getState().projection;
  if (!initialProjection || initialProjection.projectId !== input.projectId) {
    throw new Error("No active codex structure extraction review for project");
  }
  if (!initialProjection.proposalSetId) {
    throw new Error("Missing proposalSetId for codex commit");
  }
  const {
    projection,
    excluded: excludedApprovals,
    failure: excludeFailure,
  } = await excludeStaleEntityApprovals(initialProjection, input, writeScope);
  const excludedNarrativeEntityIds = new Set(
    projection.proposals
      .filter((proposal) =>
        excludedApprovals.some(
          (item) => item.proposalId === proposal.proposalId,
        ),
      )
      .map((proposal) => proposal.proposal.payload.narrativeEntityId),
  );
  if (excludedApprovals.length > 0) {
    input.onEntityApprovalsExcluded?.(excludedApprovals);
  }
  // 外す途中で失敗したときは、保留に戻した分を報告した上で投げ直す（Apply はしない）。
  if (excludeFailure) throw excludeFailure;
  if (!writeScope.isCurrent()) return null;

  // Preflight: rematch existing Relations so Apply never sends semantic duplicates.
  const rematchedRelations = rematchCodexRelationProposals({
    entities: projection.proposals,
    relations: projection.relationProposals,
    projectId: projection.projectId,
    existingRelations: projection.existingRelations ?? [],
    catalog: projection.catalog,
  });
  if (
    rematchedRelations.some(
      (row, index) =>
        row.applicability !==
        projection.relationProposals[index]?.applicability,
    )
  ) {
    useCodexStructureExtractionStore.getState().setProjection({
      ...projection,
      relationProposals: rematchedRelations,
    });
    await persistNewlySatisfiedRelationDecisions(
      projection,
      useCodexStructureExtractionStore.getState().projection ?? {
        ...projection,
        relationProposals: rematchedRelations,
      },
      writeScope,
    );
    if (!writeScope.isCurrent()) return null;
  }
  const active =
    useCodexStructureExtractionStore.getState().projection ?? projection;

  const resolveDefinitionId =
    input.resolveDefinitionId ?? ((definitionRef: string) => definitionRef);
  const encodeBaseValue = input.encodeBaseValue ?? defaultEncodeProjectedValue;
  const encodePhaseWrite = input.encodePhaseWrite ?? defaultEncodePhaseWrite;

  const operations: {
    operation: CodexDomainOperationV1;
    proposalId: string;
    revisionId: string;
  }[] = [];
  let commitMap: CommitMap = emptyCommitMap();
  const existingBindings: {
    narrativeEntityId: string;
    codexEntryId: string;
    source: "existing";
  }[] = [];

  // Seed CommitMap from already-applied Entity proposals so Relations can
  // resolve endpoints without re-sending those operations. Applied entities
  // are always "existing" for subsequent commits (even if originally create-new),
  // because Native only wires source==="existing" bindings into CommitMap.
  for (const review of active.proposals) {
    const appliedId = review.application?.appliedEntityId;
    if (!appliedId) continue;
    const narrativeEntityId = review.proposal.payload.narrativeEntityId;
    existingBindings.push({
      narrativeEntityId,
      codexEntryId: appliedId,
      source: "existing",
    });
    commitMap = registerExistingBinding(
      commitMap,
      narrativeEntityId,
      appliedId,
    );
  }

  const approvedEntities = active.proposals.filter(
    (proposal) =>
      proposal.applicability === "applicable" &&
      proposal.status === "approved" &&
      proposal.revisionId &&
      !proposal.application,
  );

  for (const review of approvedEntities) {
    const revisionId = review.revisionId!;
    const operation =
      (review.compiledOperation as CodexDomainOperationV1 | null | undefined) ??
      compileEntityOperationForReview(review, active.catalog, input);
    if (!operation) {
      throw new Error(
        `Approved entity proposal ${review.proposalId} has no compilable operation`,
      );
    }

    const narrativeEntityId = review.proposal.payload.narrativeEntityId;
    const entryId =
      "entryId" in operation.payload &&
      typeof operation.payload.entryId === "string"
        ? operation.payload.entryId
        : null;
    if (operation.kind === "codex.entry.create" && entryId) {
      commitMap = registerCreatedBinding(commitMap, narrativeEntityId, entryId);
    } else if (
      (operation.kind === "codex.entry.patch" ||
        operation.kind === "codex.entity.bind-existing") &&
      entryId
    ) {
      existingBindings.push({
        narrativeEntityId,
        codexEntryId: entryId,
        source: "existing",
      });
      commitMap = registerExistingBinding(
        commitMap,
        narrativeEntityId,
        entryId,
      );
    }

    operations.push({
      operation,
      proposalId: review.proposalId,
      revisionId,
    });
  }
  // 同じ Entry に向く patch（Entry の版を上げる）と bind-existing（承認時の版を再検査する）が
  // 1 回の commit に並ぶと、順に適用されるので、先の patch の後に bind が版違いで落ちる。
  // bind は行を書かず版も変えないので、bind を先に並べれば通る。固定した payload は変えない。
  operations.splice(
    0,
    operations.length,
    ...orderBindExistingBeforePatch(operations),
  );
  assertApplyHasNoBlockedEntityOperations(
    active,
    approvedEntities,
    operations,
    input,
  );

  const approvedRelations = active.relationProposals.filter(
    (proposal) =>
      proposal.applicability === "applicable" &&
      proposal.status === "approved" &&
      proposal.revisionId &&
      !proposal.application,
  );

  for (const review of approvedRelations) {
    const operation =
      (review.compiledOperation as CodexDomainOperationV1 | null | undefined) ??
      compileCreateCodexRelationOperation(review.proposal, commitMap, {
        projectId: input.projectId,
      });
    operations.push({
      operation,
      proposalId: review.proposalId,
      revisionId: review.revisionId!,
    });
  }

  // 外した実体に依存する Base Detail・Phase は、実体の結び付けが無いまま compile できないので
  // 今回の Apply から外す（承認の状態は触らない。実体を承認し直した後の Apply で通る）。
  const approvedBaseDetails = (active.baseDetailProposals ?? []).filter(
    (proposal) =>
      proposal.applicability === "applicable" &&
      proposal.status === "approved" &&
      proposal.revisionId &&
      !proposal.unbound &&
      !proposal.application &&
      !excludedNarrativeEntityIds.has(
        proposal.proposal.payload.narrativeEntityId,
      ),
  );
  const approvedPhases = (active.phaseProposals ?? []).filter(
    (proposal) =>
      proposal.applicability === "applicable" &&
      proposal.status === "approved" &&
      proposal.revisionId &&
      proposal.proposal.payload.binding.kind !== "unresolved" &&
      !proposal.application &&
      !excludedNarrativeEntityIds.has(
        proposal.proposal.payload.narrativeEntityId,
      ),
  );

  const phaseDetailOps = compilePhaseAndDetailOpsAfterEntities({
    commitMap,
    resolveDefinitionId,
    encodeBaseValue,
    encodePhaseWrite,
    resolveAnchorNodeId: input.resolveAnchorNodeId,
    baseDetailProposals: approvedBaseDetails.map((review) => {
      const entryId =
        commitMap.entityBindings[review.proposal.payload.narrativeEntityId]
          ?.codexEntryId;
      const definitionId = resolveDefinitionId(
        review.proposal.payload.definitionRef,
      );
      const versionKey =
        entryId !== undefined ? `${entryId}:${definitionId}` : undefined;
      return {
        proposal: review.proposal,
        proposalId: review.proposalId,
        revisionId: review.revisionId!,
        existingVersion:
          versionKey !== undefined
            ? input.existingBaseDetailVersions?.get(versionKey)
            : undefined,
      };
    }),
    phaseProposals: approvedPhases.map((review) => {
      const binding = review.proposal.payload.binding;
      const phaseKey =
        binding.kind === "bind-existing" ? binding.phaseRef : undefined;
      return {
        proposal: review.proposal,
        proposalId: review.proposalId,
        revisionId: review.revisionId!,
        existingOverrides:
          phaseKey !== undefined
            ? input.existingPhaseOverrides?.get(phaseKey)
            : undefined,
      };
    }),
  });
  operations.push(...phaseDetailOps);

  if (operations.length === 0) return 0;
  if (!active.proposalSetId) {
    throw new Error("Missing proposalSetId for codex commit");
  }

  const planFingerprint = buildApplyPlanFingerprint(
    active.runId,
    active.proposalSetId,
    operations,
  );
  let ids = applyIdsByPlanFingerprint.get(planFingerprint);
  if (!ids) {
    ids = { requestId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
    applyIdsByPlanFingerprint.set(planFingerprint, ids);
  }

  if (!writeScope.isCurrent()) return null;
  try {
    await prepareAndApplyCodexCommit(
      {
        projectId: input.projectId,
        runId: active.runId,
        proposalSetId: active.proposalSetId,
        requestId: ids.requestId,
        sessionId: ids.sessionId,
        surface: "codex/CodexStructureExtractDialog",
        operations,
        existingBindings,
      },
      { isCurrent: writeScope.isCurrent },
    );
  } catch (error) {
    // 送る前に作業場が替わった。控えは残し、押し直しで同じ request・session を使う。
    if (error instanceof CodexCommitScopeChangedError) return null;
    throw error;
  }

  applyIdsByPlanFingerprint.delete(planFingerprint);

  return operations.length;
}

function compileEntityOperationForReview(
  review: CodexEntityReviewProposal,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
  input?: Pick<
    ApplyCodexStructureExtractionInput,
    "entries" | "resolveTypeSlug"
  >,
): CodexDomainOperationV1 | null {
  const binding = review.proposal.payload.binding;
  const narrativeEntityId = review.proposal.payload.narrativeEntityId;
  const resolveTypeSlug =
    input?.resolveTypeSlug ??
    ((typeRef: string) => resolveCodexTypeSlug(typeRef, catalog));

  if (binding.kind === "create-new") {
    const typeRef =
      review.proposal.payload.typeResolution.status === "resolved"
        ? review.proposal.payload.typeResolution.typeRef
        : "character";
    return compileCreateCodexEntryOperation({
      narrativeEntityId,
      typeSlug: resolveTypeSlug(typeRef),
      name: binding.entry.name,
      aliases: binding.entry.aliases,
      summary: binding.entry.summary,
    });
  }

  if (binding.kind === "bind-existing") {
    const entryId = resolveCodexEntitySourceKey(binding.entityRef, catalog);
    const catalogEntity = catalog?.entities.find(
      (entity) =>
        entity.sourceKey === entryId || entity.ref === binding.entityRef,
    );
    const live = input?.entries.find((entry) => entry.id === entryId);
    const baseVersion =
      live?.version ?? catalogEntity?.expectedVersion ?? undefined;
    if (baseVersion == null) {
      throw new Error(
        `Missing baseVersion for bind-existing entry ${binding.entityRef}`,
      );
    }
    const existingAliases =
      live != null
        ? parseAliases(live.aliases)
        : [...(catalogEntity?.aliases ?? [])];
    const patch = compilePatchCodexEntryOperation({
      narrativeEntityId,
      entryId,
      baseVersion,
      aliasesToAdd: binding.enrichment.aliasesToAdd,
      existingAliases,
      summary: binding.enrichment.summary,
    });
    if (patch) return patch;
    return compileBindExistingCodexEntityOperation({
      narrativeEntityId,
      entryId,
      baseVersion,
    });
  }

  return null;
}

/** 一括承認の編集キューの中で、結び付けが一括の条件を満たさなくなっていたことを示す。 */
export class BulkExactBindNoLongerSafeError extends Error {
  constructor(
    readonly reason: ExactBindDecline | "no-longer-safe" | "not-bind-operation",
  ) {
    super(`bulk exact-bind no longer safe: ${reason}`);
    this.name = "BulkExactBindNoLongerSafeError";
  }
}

/** 作者が足すと決めた別名（打ち手 1）が条件を外れたとき。画面は理由ごとの文言を出す。 */
export class CodexSurfaceAliasNotAllowedError extends Error {
  readonly reason: SurfaceAliasDecline;
  constructor(reason: SurfaceAliasDecline) {
    super(`Surface alias is not allowed: ${reason}`);
    this.name = "CodexSurfaceAliasNotAllowedError";
    this.reason = reason;
  }
}

/** Apply の前に止めた理由。decision は書かない（作者がカードで直してから取り込み直す）。 */
export type CodexStructureApplyBlockKind =
  /** 同じ Entry に向く patch（別名・要約を書く承認）が 2 件以上ある。commit が丸ごと失敗する。 */
  | "same-entry-patch"
  /** 作者が足すと決めた別名が、今の Codex では条件を外れた。 */
  | "surface-alias";

export class CodexStructureApplyBlockedError extends Error {
  readonly kind: CodexStructureApplyBlockKind;
  readonly displayTitles: readonly string[];
  constructor(
    kind: CodexStructureApplyBlockKind,
    displayTitles: readonly string[],
  ) {
    super(`Codex structure apply blocked: ${kind}`);
    this.name = "CodexStructureApplyBlockedError";
    this.kind = kind;
    this.displayTitles = displayTitles;
  }
}

function surfaceAliasRecordsFromEntries(
  entries: ApplyCodexStructureExtractionInput["entries"],
): SurfaceAliasRecord[] | null {
  if (
    entries.length === 0 ||
    !entries.every((entry) => entry.name !== undefined)
  ) {
    return null;
  }
  return entries.map((entry) => ({
    key: entry.id,
    name: entry.name ?? "",
    aliases: entry.aliases,
    excludedAliases: entry.excludedAliases,
  }));
}

/**
 * 表記を結び先の別名に足してよいか（打ち手 1、§14 の T1-3）。`entries`（DB から読んだ
 * プロジェクト全体の Codex）があればそれで、無ければ run の catalog で見込みを出す（除外語は見ない）。
 * `sameEntry` は同じ抽出の他の提案との衝突も見るか（Apply の前は承認済みの op どうしを別に数える）。
 */
export function surfaceAliasVerdictForReview(
  review: CodexEntityReviewProposal,
  projection: Pick<
    CodexStructureExtractionReviewProjection,
    "proposals" | "catalog"
  >,
  entries?: ApplyCodexStructureExtractionInput["entries"],
  options: { readonly sameEntry?: boolean } = {},
): SurfaceAliasVerdict {
  const payload = review.proposal.payload;
  const binding = payload.binding;
  if (binding.kind !== "bind-existing") {
    return { ok: false, reason: "not-bind-existing" };
  }
  if (
    options.sameEntry !== false &&
    hasOtherPatchOnSameEntry(
      projection.proposals,
      review.proposalId,
      binding.entityRef,
    )
  ) {
    return { ok: false, reason: "same-entry-patch" };
  }
  const fromEntries = entries ? surfaceAliasRecordsFromEntries(entries) : null;
  if (fromEntries) {
    return evaluateSurfaceAlias({
      surface: payload.canonicalName,
      targetKey: resolveCodexEntitySourceKey(
        binding.entityRef,
        projection.catalog,
      ),
      records: fromEntries,
    });
  }
  return evaluateSurfaceAlias({
    surface: payload.canonicalName,
    targetKey: binding.entityRef,
    records: (projection.catalog?.entities ?? []).map((entity) => ({
      key: entity.ref,
      name: entity.name,
      aliases: entity.aliases ?? [],
    })),
  });
}

function assertBulkExactBindStillSafe(
  entity: CodexEntityReviewProposal,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
  entries: ApplyCodexStructureExtractionInput["entries"] | undefined,
): void {
  if (
    entity.applicability !== "applicable" ||
    entity.status !== "unreviewed" ||
    entity.application ||
    entity.proposal.payload.binding.kind !== "bind-existing" ||
    !isSafeExistingExactBindForCodexEntityBulkApprove(entity.safety) ||
    !entries
  ) {
    throw new BulkExactBindNoLongerSafeError("no-longer-safe");
  }
  const verdict = recheckExactBindAgainstEntries(
    entity.proposal.payload,
    catalog,
    entries,
  );
  if (!verdict.ok) throw new BulkExactBindNoLongerSafeError(verdict.reason);
  // 通すのは Codex の行を書かない bind だけ。patch に compile される組は外す。
  if (
    compileEntityOperationForReview(entity, catalog, { entries })?.kind !==
    "codex.entity.bind-existing"
  ) {
    throw new BulkExactBindNoLongerSafeError("not-bind-operation");
  }
}

interface DecideCodexStructureProposalArgs {
  readonly proposalId: string;
  readonly status: NarrativeProposalStatus;
  readonly kind?: "entity" | "relation";
  /**
   * 今の Codex の Entry。渡すと、承認で固定する op の baseVersion・既存の別名は run 時点の
   * catalog でなく今の値から取る（承認し直しが古い版を持ち越さない）。
   */
  readonly entries?: ApplyCodexStructureExtractionInput["entries"];
  /** 一括承認で通した完全一致の結び付け。decision の記録（decisionJson）に印を残す。 */
  readonly bulkExactBind?: boolean;
}

/** 待つ間に作業場や承認対象の版が替わって書かなかった時は `false` を返す。 */
export async function decideCodexStructureProposal(
  args: DecideCodexStructureProposalArgs,
): Promise<void | false> {
  return decideInWriteScope(args, captureReviewWriteScope());
}

type BulkApprovals = Map<string, { revisionId: string; isBind: boolean }>;

async function decideInWriteScope(
  args: DecideCodexStructureProposalArgs,
  writeScope: ReviewWriteScope,
  bulkApprovals?: BulkApprovals,
): Promise<void | false> {
  // 順番待ちの先頭の保存や承認が進めた版に、後から同じ承認を書き直さない。
  const generation = getEntityReviewGeneration();
  const pressed =
    args.kind !== "relation" && args.status === "approved"
      ? useCodexStructureExtractionStore
          .getState()
          .projection?.proposals.find(
            (item) => item.proposalId === args.proposalId,
          )
      : undefined;
  const decide = async (): Promise<void | false> => {
    if (!writeScope.isCurrent()) return false;
    if (pressed && generation !== getEntityReviewGeneration()) {
      if (bulkApprovals)
        throw new BulkExactBindNoLongerSafeError("no-longer-safe");
      return false;
    }
    const projection = useCodexStructureExtractionStore.getState().projection;
    if (!projection)
      throw new Error("No active codex structure extraction review");
    const scope = captureReviewEditScope(projection);
    const kind = args.kind ?? "entity";
    const proposal =
      kind === "entity"
        ? projection.proposals.find(
            (item) => item.proposalId === args.proposalId,
          )
        : projection.relationProposals.find(
            (item) => item.proposalId === args.proposalId,
          );
    if (!proposal?.revisionId) {
      throw new Error(`Proposal ${args.proposalId} missing revisionId`);
    }
    if (pressed && pressed.revisionId !== proposal.revisionId) {
      if (bulkApprovals)
        throw new BulkExactBindNoLongerSafeError("no-longer-safe");
      return false;
    }
    assertProposalNotApplied(proposal, "decide");
    if (
      kind === "relation" &&
      (proposal as CodexRelationReviewProposal).applicability ===
        "already-satisfied"
    ) {
      throw new Error(
        `Cannot decide already-satisfied Relation ${args.proposalId}`,
      );
    }
    if (args.status === "unreviewed") {
      if (kind === "entity") {
        useCodexStructureExtractionStore
          .getState()
          .updateProposalStatus(args.proposalId, args.status);
      } else {
        useCodexStructureExtractionStore
          .getState()
          .updateRelationProposalStatus(args.proposalId, args.status);
      }
      return;
    }

    const startedRevisionId = proposal.revisionId;
    let revisionId = startedRevisionId;
    let compiledOperation: CodexCompiledDomainOperation | null = null;
    let alreadySatisfiedLocal: CodexRelationReviewProposal | null = null;
    let relationApplicability: CodexRelationReviewProposal | null = null;

    if (
      args.status === "approved" &&
      kind === "entity" &&
      isLearnedRuleChangeBlocked(proposal as CodexEntityReviewProposal)
    ) {
      if (args.bulkExactBind) {
        throw new BulkExactBindNoLongerSafeError("no-longer-safe");
      }
      if ((proposal as CodexEntityReviewProposal).identityRuleExcluded) {
        throw new CodexIdentityRuleExcludedError(args.proposalId);
      }
      throw new Error(
        `Cannot approve Entity ${args.proposalId}: ${BLOCKED_REASON_LEARNED_RULE_CHANGED}`,
      );
    }

    // 一括の結び付けは、編集キューの中の最新の提案にもう一度条件をかける（一括の再検査の後に
    // 1 件ずつの編集が先にキューへ入っていても、編集後の内容をそのまま通さない）。Native には
    // 何も書いていない除外なので、失敗時の再同期（下の try の catch）の外で投げる。
    if (args.status === "approved" && kind === "entity" && args.bulkExactBind) {
      assertBulkExactBindStillSafe(
        proposal as CodexEntityReviewProposal,
        projection.catalog,
        args.entries,
      );
    }
    // 作者が足すと決めた別名（打ち手 1）は、承認の時点の今の Codex でもう一度確かめる。
    if (
      args.status === "approved" &&
      kind === "entity" &&
      hasSurfaceAlias((proposal as CodexEntityReviewProposal).proposal.payload)
    ) {
      const verdict = surfaceAliasVerdictForReview(
        proposal as CodexEntityReviewProposal,
        projection,
        args.entries,
      );
      if (!verdict.ok)
        throw new CodexSurfaceAliasNotAllowedError(verdict.reason);
    }

    const decision =
      args.status === "approved"
        ? "approved"
        : args.status === "rejected"
          ? "rejected"
          : args.status === "held"
            ? "held"
            : "deferred";

    if (args.status === "approved" && kind === "relation") {
      relationApplicability =
        rematchCodexRelationProposals({
          entities: projection.proposals,
          relations: projection.relationProposals,
          projectId: projection.projectId,
          existingRelations: projection.existingRelations ?? [],
          catalog: projection.catalog,
        }).find((item) => item.proposalId === args.proposalId) ?? null;
      if (
        relationApplicability?.applicability === "blocked" &&
        (relationApplicability.blockedReason === BLOCKED_REASON_RELATION_SELF ||
          relationApplicability.blockedReason ===
            BLOCKED_REASON_RELATION_DUPLICATE)
      ) {
        throw new Error(
          `Cannot approve Relation ${args.proposalId}: ${relationApplicability.blockedReason}`,
        );
      }
    }

    if (!writeScope.isCurrent()) return false;
    try {
      if (args.status === "approved") {
        if (kind === "entity") {
          const entity = proposal as CodexEntityReviewProposal;
          const operation = compileEntityOperationForReview(
            entity,
            projection.catalog,
            args.entries ? { entries: args.entries } : undefined,
          );
          if (!operation) {
            throw new Error(
              `Cannot approve blocked/unresolved entity proposal ${args.proposalId}`,
            );
          }
          compiledOperation = {
            kind: operation.kind,
            payload: operation.payload as unknown as Readonly<
              Record<string, unknown>
            >,
          };
        } else {
          const relation = proposal as CodexRelationReviewProposal;
          const rematched = relationApplicability ?? relation;
          if (
            rematched.existingRelationRef !== undefined &&
            rematched.applicability !== "already-satisfied"
          ) {
            throw new Error(
              `Cannot approve already-satisfied Relation ${args.proposalId}`,
            );
          }
          if (rematched.applicability === "already-satisfied") {
            if (!rematched.revisionId) {
              throw new Error(
                `Cannot defer already-satisfied Relation ${args.proposalId}: missing revisionId`,
              );
            }
            await appendHumanDecision({
              runId: projection.runId,
              projectId: projection.projectId,
              proposalId: rematched.proposalId,
              revisionId: rematched.revisionId,
              decision: "deferred",
              decisionJson: {
                reason: "already-satisfied",
                existingRelationRef: rematched.existingRelationRef ?? null,
              },
              createdBy: CODEX_STRUCTURE_LEASE_OWNER,
            });
            alreadySatisfiedLocal = rematched;
          } else {
            if (!relationEndpointsReady(relation, projection.proposals)) {
              throw new Error(
                `Cannot approve Relation ${args.proposalId}: 先に両端の Entity proposal を承認してください`,
              );
            }
            let commitMap = emptyCommitMap();
            for (const entity of projection.proposals) {
              const op = entity.compiledOperation;
              if (!op) continue;
              const narrativeEntityId =
                entity.proposal.payload.narrativeEntityId;
              const entryId =
                typeof op.payload.entryId === "string"
                  ? op.payload.entryId
                  : null;
              if (!entryId) continue;
              if (op.kind === "codex.entry.create") {
                commitMap = registerCreatedBinding(
                  commitMap,
                  narrativeEntityId,
                  entryId,
                );
              } else {
                commitMap = registerExistingBinding(
                  commitMap,
                  narrativeEntityId,
                  entryId,
                );
              }
            }
            const operation = compileCreateCodexRelationOperation(
              relation.proposal,
              commitMap,
              { projectId: projection.projectId },
            );
            compiledOperation = {
              kind: operation.kind,
              payload: operation.payload as unknown as Readonly<
                Record<string, unknown>
              >,
            };
          }
        }

        if (!alreadySatisfiedLocal) {
          const result = await reviseAndDecideAsHuman({
            runId: projection.runId,
            projectId: projection.projectId,
            proposalId: args.proposalId,
            expectedCurrentRevisionId: revisionId,
            payloadJson: buildCodexReviewRevisionEnvelope({
              reviewPayload:
                kind === "entity"
                  ? (proposal as CodexEntityReviewProposal).proposal.payload
                  : (proposal as CodexRelationReviewProposal).proposal.payload,
              compiledOperation,
            }) as unknown as Readonly<Record<string, unknown>>,
            inheritReconciliationEnvelope: proposal.reconciliationEnvelopeDigest
              ? {
                  parentRevisionId: revisionId,
                  expectedEnvelopeDigest: proposal.reconciliationEnvelopeDigest,
                }
              : undefined,
            decision,
            ...(args.bulkExactBind && kind === "entity"
              ? { decisionJson: { source: BULK_EXACT_BIND_DECISION_SOURCE } }
              : {}),
            createdBy: "codex-structure-extract-dialog",
          });
          revisionId = result.revisionId;
          bulkApprovals?.set(args.proposalId, {
            revisionId,
            isBind: !!args.bulkExactBind,
          });
        }
      } else {
        await appendHumanDecision({
          runId: projection.runId,
          projectId: projection.projectId,
          proposalId: args.proposalId,
          revisionId,
          decision,
          createdBy: "codex-structure-extract-dialog",
        });
      }
    } catch (error) {
      await resyncReviewAfterEditFailure(scope);
      if (
        error instanceof Error &&
        error.message.includes(BLOCKED_REASON_IDENTITY_RULE_EXCLUDED)
      ) {
        if (args.bulkExactBind) {
          throw new BulkExactBindNoLongerSafeError("no-longer-safe");
        }
        throw new CodexIdentityRuleExcludedError(args.proposalId, {
          cause: error,
        });
      }
      throw error;
    }

    if (!writeScope.isCurrent()) return;
    const latest = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(latest, scope) || !latest) return;

    if (alreadySatisfiedLocal) {
      useCodexStructureExtractionStore.getState().setProjection({
        ...latest,
        relationProposals: latest.relationProposals.map((item) =>
          item.proposalId === args.proposalId ? alreadySatisfiedLocal! : item,
        ),
        ...recountProjection(
          latest.proposals,
          latest.relationProposals.map((item) =>
            item.proposalId === args.proposalId ? alreadySatisfiedLocal! : item,
          ),
        ),
      });
      return;
    }

    const currentRow =
      kind === "entity"
        ? latest.proposals.find((item) => item.proposalId === args.proposalId)
        : latest.relationProposals.find(
            (item) => item.proposalId === args.proposalId,
          );
    if (!currentRow) return;

    // Do not clobber a revision that advanced while Native was in flight
    // (e.g. forceNative resync or another surface writing the same run).
    if (
      currentRow.revisionId !== startedRevisionId &&
      currentRow.revisionId !== revisionId
    ) {
      return;
    }

    if (kind === "entity") {
      useCodexStructureExtractionStore.getState().setProjection({
        ...latest,
        proposals: latest.proposals.map((item) =>
          item.proposalId === args.proposalId
            ? {
                ...item,
                status: args.status,
                revisionId,
                compiledOperation:
                  args.status === "approved" ? compiledOperation : null,
                bulkApprovedExactBind:
                  args.status === "approved" && args.bulkExactBind === true,
                staleBind: false,
                staleBindCause: undefined,
                carriedOver: false,
              }
            : item,
        ),
        ...recountProjection(
          latest.proposals.map((item) =>
            item.proposalId === args.proposalId
              ? { ...item, status: args.status, revisionId }
              : item,
          ),
          latest.relationProposals,
        ),
      });
    } else {
      useCodexStructureExtractionStore.getState().setProjection({
        ...latest,
        relationProposals: latest.relationProposals.map((item) =>
          item.proposalId === args.proposalId
            ? {
                ...item,
                status: args.status,
                revisionId,
                compiledOperation:
                  args.status === "approved" ? compiledOperation : null,
              }
            : item,
        ),
        ...recountProjection(
          latest.proposals,
          latest.relationProposals.map((item) =>
            item.proposalId === args.proposalId
              ? { ...item, status: args.status, revisionId }
              : item,
          ),
        ),
      });
    }
  };
  // 提案ごとの順番を外側に置き、同じ提案への後の操作が追い越さないようにする。関係の承認は
  // その中で承認全体の順番にも入り、前の承認が store に反映された後に判定する。
  return enqueueProposalEdit(args.proposalId, () =>
    args.kind === "relation" && args.status === "approved"
      ? enqueueRelationApproval(decide)
      : decide(),
  );
}

export interface BulkApproveSafeCodexStructureResult {
  /** 承認できた件数（新規作成と既存への結び付けの合計）。 */
  readonly approved: number;
  readonly approvedCreateNew: number;
  readonly approvedBindExisting: number;
  readonly failed: readonly {
    readonly proposalId: string;
    readonly error: string;
  }[];
  /**
   * 一括の対象だったが、個別判断中か実行時の再検査で外した提案。
   * `codex-unreadable` は今の Codex を読めなかったもの（新規作成は通す）。
   */
  readonly excluded: readonly {
    readonly proposalId: string;
    readonly reason:
      | ExactBindDecline
      | "codex-unreadable"
      | "not-bind-operation"
      | "no-longer-safe";
  }[];
}

export interface BulkApproveSafeCodexStructureOptions {
  /** 今の Codex の Entry。渡さなければ結び付けがあるときだけ DB から読み直す。 */
  readonly entries?: readonly CurrentCodexEntryRecord[];
  /** 今の Codex の読み出し（既定は DB）。試験と呼び出し側の差し替え用。 */
  readonly readEntries?: (
    projectId: string,
  ) => Promise<readonly CurrentCodexEntryRecord[]>;
}

/**
 * 今の Codex の Entry（プロジェクト全体。検索・種別の絞り込みの影響を受けない）を DB から読む。
 * 本文・アイコンを読まない軽い投影。一括承認の再検査・承認の op の版・Apply の前の古さの検査は
 * どれも、画面の store（絞り込まれうる）でなくこれを使う。
 */
export async function readCurrentCodexEntries(
  projectId: string,
): Promise<readonly CurrentCodexEntryRecord[]> {
  const rows = await listCodexContextMetadata(projectId);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    aliases: row.aliases,
    type: row.type,
    version: row.version,
    excludedAliases: row.excludedAliases ?? null,
  }));
}

/**
 * Persist-aware bulk approve for safe Entity proposals.
 * Loops decideInWriteScope (revision + decision + Relation re-eval).
 * Continues after individual failures and reports them.
 *
 * 対象は新規作成と、完全一致の既存への結び付け（設計 §3）。結び付けは、実行時に今の Codex を
 * 1 回読み直して (b)(g)(h) を引き直し、変わっていたものを外して報告する。承認の直前には
 * 件ごとに最新の projection から旗を引き直す（run の中の編集・候補の選び直しを拾う）。
 */
export async function bulkApproveSafeCodexStructureProposals(
  options: BulkApproveSafeCodexStructureOptions = {},
): Promise<BulkApproveSafeCodexStructureResult> {
  const writeScope = captureReviewWriteScope();
  const projection = useCodexStructureExtractionStore.getState().projection;
  if (!projection) {
    throw new Error("No active codex structure extraction review");
  }
  const isTarget = (proposal: CodexEntityReviewProposal) =>
    proposal.applicability === "applicable" &&
    proposal.status === "unreviewed" &&
    !proposal.application &&
    !isLearnedRuleChangeBlocked(proposal) &&
    !proposal.identityRuleExclusionApplied &&
    isSafeForCodexEntityBulkApprove(proposal.safety);
  const { bulk: batch, pending: individual } = useEntityDecisions.getState();
  const pending = batch?.pending ?? individual;
  const targets = projection.proposals.filter((proposal) =>
    batch ? batch.ids.has(proposal.proposalId) : isTarget(proposal),
  );
  const bindsExist = targets.some(
    (proposal) =>
      !pending.has(proposal.proposalId) &&
      proposal.proposal.payload.binding.kind === "bind-existing",
  );

  let entries: readonly CurrentCodexEntryRecord[] | null = null;
  if (bindsExist) {
    try {
      entries =
        options.entries ??
        (await (options.readEntries ?? readCurrentCodexEntries)(
          projection.projectId,
        ));
    } catch {
      entries = null;
    }
  }

  const approved: BulkApprovals = new Map();
  const failed: { proposalId: string; error: string }[] = [];
  const excluded: {
    proposalId: string;
    reason: BulkApproveSafeCodexStructureResult["excluded"][number]["reason"];
  }[] = [];
  const scope = captureReviewEditScope(projection);

  for (const initial of targets) {
    // 作業場が替わったら、残りは承認も報告もしない。
    if (!writeScope.isCurrent()) break;
    const latest = useCodexStructureExtractionStore.getState().projection;
    if (!latest || !reviewEditScopeMatches(latest, scope)) {
      // review が別の run・scope に変わった。残りは承認せず、報告だけ残す。
      for (const rest of targets.slice(targets.indexOf(initial))) {
        excluded.push({
          proposalId: rest.proposalId,
          reason: "no-longer-safe",
        });
      }
      break;
    }
    const proposal = latest.proposals.find(
      (item) => item.proposalId === initial.proposalId,
    );
    if (
      !proposal ||
      !isTarget(proposal) ||
      pending.has(initial.proposalId) ||
      useEntityDecisions.getState().pending.has(initial.proposalId)
    ) {
      excluded.push({
        proposalId: initial.proposalId,
        reason: "no-longer-safe",
      });
      continue;
    }
    const isBind = proposal.proposal.payload.binding.kind === "bind-existing";
    if (isBind) {
      if (!entries) {
        excluded.push({
          proposalId: proposal.proposalId,
          reason: "codex-unreadable",
        });
        continue;
      }
      const verdict = recheckExactBindAgainstEntries(
        proposal.proposal.payload,
        latest.catalog,
        entries,
      );
      if (!verdict.ok) {
        excluded.push({
          proposalId: proposal.proposalId,
          reason: verdict.reason,
        });
        continue;
      }
      // 通すのは Codex の行を書かない bind だけ。patch に compile される組は外す。
      let operationKind: string | undefined;
      try {
        operationKind = compileEntityOperationForReview(
          proposal,
          latest.catalog,
          { entries },
        )?.kind;
      } catch (error) {
        failed.push({
          proposalId: proposal.proposalId,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (operationKind !== "codex.entity.bind-existing") {
        excluded.push({
          proposalId: proposal.proposalId,
          reason: "not-bind-operation",
        });
        continue;
      }
    }
    try {
      const decided = await decideInWriteScope(
        {
          proposalId: proposal.proposalId,
          status: "approved",
          kind: "entity",
          ...(isBind && entries ? { entries, bulkExactBind: true } : {}),
        },
        writeScope,
        approved,
      );
      if (decided === false) break;
    } catch (error) {
      if (error instanceof BulkExactBindNoLongerSafeError) {
        excluded.push({
          proposalId: proposal.proposalId,
          reason: error.reason,
        });
        continue;
      }
      failed.push({
        proposalId: proposal.proposalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // 詳細欄は一括中も編集できる。承認の後ろに並んだ保存まで待ち、承認が残った版だけを数える。
  if (approved.size && writeScope.isCurrent()) {
    await waitForEntitySaves(
      [...approved.keys()].map((id) => proposalEditQueues.get(id)),
    );
  }
  const latest = useCodexStructureExtractionStore.getState().projection;
  if (
    writeScope.isCurrent() &&
    latest &&
    reviewEditScopeMatches(latest, scope)
  ) {
    for (const row of latest.proposals) {
      const receipt = approved.get(row.proposalId);
      if (
        receipt &&
        (row.status !== "approved" || row.revisionId !== receipt.revisionId)
      ) {
        approved.delete(row.proposalId);
      }
    }
  }
  const approvedBindExisting = [...approved.values()].filter(
    (item) => item.isBind,
  ).length;
  const approvedCreateNew = approved.size - approvedBindExisting;
  return {
    approved: approved.size,
    approvedCreateNew,
    approvedBindExisting,
    failed,
    excluded,
  };
}

export async function reviseCodexStructureProposal(args: {
  readonly proposalId: string;
  readonly patch: BindCodexEntityPayloadPatch;
  /**
   * 別名に足す印を入れるときに、今の Codex（プロジェクト全体）を読む。既定は DB。
   * 読めなければ run の catalog で判定する（除外語は見ない）。
   */
  readonly readEntries?: (
    projectId: string,
  ) => Promise<readonly CurrentCodexEntryRecord[]>;
}): Promise<void> {
  const writeScope = captureReviewWriteScope();
  return enqueueProposalEdit(args.proposalId, async () => {
    if (!writeScope.isCurrent()) return;
    const store = useCodexStructureExtractionStore.getState();
    const projection = store.projection;
    if (!projection)
      throw new Error("No active codex structure extraction review");
    const scope = captureReviewEditScope(projection);
    const current = projection.proposals.find(
      (item) => item.proposalId === args.proposalId,
    );
    if (!current?.revisionId) {
      throw new Error(`Proposal ${args.proposalId} missing revisionId`);
    }
    assertProposalNotApplied(current, "revise");
    const nextPayload = patchBindCodexEntityPayload(
      current.proposal.payload,
      args.patch,
    );
    // 印の切替だけで何も変わらない（AI の明示の別名と同じ表記など）ときは、revision を作らない
    // （作ると承認が戻るだけになる）。
    const binding = current.proposal.payload.binding;
    if (
      Object.keys(args.patch).every((key) => key === "addSurfaceAlias") &&
      binding.kind === "bind-existing" &&
      nextPayload.binding.kind === "bind-existing" &&
      JSON.stringify(nextPayload.binding.enrichment.aliasesToAdd) ===
        JSON.stringify(binding.enrichment.aliasesToAdd)
    ) {
      return;
    }
    // 別名に足す印を入れるときは、今の Codex（除外語を含む）で足してよい表記かを確かめる。
    // Native には何も書いていないので、失敗時の再同期の外で投げる。
    if (args.patch.addSurfaceAlias === true && hasSurfaceAlias(nextPayload)) {
      const entries = await (args.readEntries ?? readCurrentCodexEntries)(
        projection.projectId,
      ).catch(() => undefined);
      if (!writeScope.isCurrent()) return;
      const verdict = surfaceAliasVerdictForReview(
        { ...current, proposal: { ...current.proposal, payload: nextPayload } },
        projection,
        entries,
      );
      if (!verdict.ok)
        throw new CodexSurfaceAliasNotAllowedError(verdict.reason);
    }
    let result: { revisionId: string };
    try {
      result = await appendRevision({
        runId: projection.runId,
        projectId: projection.projectId,
        proposalId: args.proposalId,
        expectedCurrentRevisionId: current.revisionId,
        payloadJson: buildCodexReviewRevisionEnvelope({
          reviewPayload: nextPayload,
        }) as unknown as Readonly<Record<string, unknown>>,
        inheritReconciliationEnvelope: current.reconciliationEnvelopeDigest
          ? {
              parentRevisionId: current.revisionId,
              expectedEnvelopeDigest: current.reconciliationEnvelopeDigest,
            }
          : undefined,
        createdBy: "codex-structure-extract-dialog",
      });
    } catch (error) {
      await resyncReviewAfterEditFailure(scope);
      throw error;
    }
    if (!writeScope.isCurrent()) return;
    const latest = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(latest, scope) || !latest) return;
    const before = latest;
    store.reviseProposalFields(args.proposalId, args.patch);
    const mid = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(mid, scope) || !mid) return;
    useCodexStructureExtractionStore.getState().setProjection({
      ...mid,
      proposals: mid.proposals.map((proposal) =>
        proposal.proposalId === args.proposalId
          ? {
              ...proposal,
              revisionId: result.revisionId,
              status: "unreviewed",
              bulkApprovedExactBind: false,
              staleBind: false,
              staleBindCause: undefined,
              carriedOver: false,
            }
          : proposal,
      ),
    });
    const after = useCodexStructureExtractionStore.getState().projection;
    if (after && reviewEditScopeMatches(after, scope)) {
      await persistNewlySatisfiedRelationDecisions(before, after, writeScope);
    }
  });
}

/** Call only from inside the mutation queue of `proposalId`. */
async function appendAlreadySatisfiedDecisionUnderLock(
  proposalId: string,
  scope: ReviewEditScope,
  writeScope: ReviewWriteScope,
): Promise<void> {
  const latest = useCodexStructureExtractionStore.getState().projection;
  if (!reviewEditScopeMatches(latest, scope) || !latest) return;
  const current = latest.relationProposals.find(
    (item) => item.proposalId === proposalId,
  );
  if (
    current?.applicability !== "already-satisfied" ||
    !current.revisionId ||
    current.application
  ) {
    return;
  }
  if (!writeScope.isCurrent()) return;
  await appendDecision({
    runId: latest.runId,
    projectId: latest.projectId,
    proposalId: current.proposalId,
    revisionId: current.revisionId,
    decision: "deferred",
    decisionJson: {
      reason: "already-satisfied",
      existingRelationRef: current.existingRelationRef ?? null,
    },
    createdBy: CODEX_STRUCTURE_LEASE_OWNER,
  });
}

async function persistNewlySatisfiedRelationDecisions(
  before: CodexStructureExtractionReviewProjection,
  after: CodexStructureExtractionReviewProjection,
  writeScope: ReviewWriteScope,
  options?: {
    /** Proposal IDs whose mutation queue is already held by the caller. */
    readonly alreadyLockedProposalIds?: readonly string[];
  },
): Promise<void> {
  const scope = captureReviewEditScope(after);
  const alreadyLocked = new Set(options?.alreadyLockedProposalIds ?? []);
  for (const relation of after.relationProposals) {
    if (
      relation.applicability !== "already-satisfied" ||
      !relation.revisionId
    ) {
      continue;
    }
    const previous = before.relationProposals.find(
      (item) => item.proposalId === relation.proposalId,
    );
    if (previous?.applicability === "already-satisfied") continue;

    // Relation auto-decision must share the proposal mutation queue with
    // revise/swap/decide. A Relation's own edit already holds that queue, so
    // its decision is recorded in place. Failures must not reject the parent
    // edit — its revision is already committed on Native.
    try {
      if (alreadyLocked.has(relation.proposalId)) {
        await appendAlreadySatisfiedDecisionUnderLock(
          relation.proposalId,
          scope,
          writeScope,
        );
      } else {
        await enqueueProposalEdit(relation.proposalId, () =>
          appendAlreadySatisfiedDecisionUnderLock(
            relation.proposalId,
            scope,
            writeScope,
          ),
        );
      }
    } catch {
      await resyncReviewAfterEditFailure(scope);
    }
  }
}

/**
 * Persist Binding resolution to Native and rematch Relations for already-satisfied.
 */
export async function resolveCodexStructureBinding(args: {
  readonly proposalId: string;
  readonly resolution:
    | { readonly kind: "create-new" }
    | { readonly kind: "bind-existing"; readonly entityRef: string };
}): Promise<void> {
  const writeScope = captureReviewWriteScope();
  return enqueueProposalEdit(args.proposalId, async () => {
    if (!writeScope.isCurrent()) return;
    const store = useCodexStructureExtractionStore.getState();
    const projection = store.projection;
    if (!projection)
      throw new Error("No active codex structure extraction review");
    const scope = captureReviewEditScope(projection);
    const current = projection.proposals.find(
      (item) => item.proposalId === args.proposalId,
    );
    if (!current?.revisionId) {
      throw new Error(`Proposal ${args.proposalId} missing revisionId`);
    }
    assertProposalNotApplied(current, "resolve binding");
    const nextPayload = resolveBindCodexEntityPayload(
      current.proposal,
      args.resolution,
    );
    let result: { revisionId: string };
    try {
      result = await appendRevision({
        runId: projection.runId,
        projectId: projection.projectId,
        proposalId: args.proposalId,
        expectedCurrentRevisionId: current.revisionId,
        payloadJson: buildCodexReviewRevisionEnvelope({
          reviewPayload: nextPayload,
        }) as unknown as Readonly<Record<string, unknown>>,
        inheritReconciliationEnvelope: current.reconciliationEnvelopeDigest
          ? {
              parentRevisionId: current.revisionId,
              expectedEnvelopeDigest: current.reconciliationEnvelopeDigest,
            }
          : undefined,
        createdBy: CODEX_STRUCTURE_LEASE_OWNER,
      });
    } catch (error) {
      await resyncReviewAfterEditFailure(scope);
      throw error;
    }
    if (!writeScope.isCurrent()) return;
    const latest = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(latest, scope) || !latest) return;
    const before = latest;
    store.resolveBinding(args.proposalId, args.resolution);
    const mid = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(mid, scope) || !mid) return;
    useCodexStructureExtractionStore.getState().setProjection({
      ...mid,
      proposals: mid.proposals.map((proposal) =>
        proposal.proposalId === args.proposalId
          ? { ...proposal, revisionId: result.revisionId, status: "unreviewed" }
          : proposal,
      ),
    });
    const after = useCodexStructureExtractionStore.getState().projection;
    if (after && reviewEditScopeMatches(after, scope)) {
      await persistNewlySatisfiedRelationDecisions(before, after, writeScope);
    }
  });
}

/**
 * 規則で結んだ提案の結び先を、別の既存の項目へ選び直す（この提案だけ）。作者の版を足すので、規則は
 * 変えない（次の解析では規則の結び先に戻る）。Native は結び先の違う版を受け付け、規則の印は
 * 外れる。結び先が変わると関係の「すでに満たされている」判定も変わるので、画面で組み直し、
 * Native が改版した関係は新しい版を取り込む。待つ間に作業場が替わって書かなかった時だけ `false` を返す。
 */
export async function rebindCodexStructureProposal(args: {
  readonly proposalId: string;
  readonly entityRef: string;
}): Promise<void | false> {
  const writeScope = captureReviewWriteScope();
  return enqueueProposalEdit(args.proposalId, async () => {
    if (!writeScope.isCurrent()) return false;
    const store = useCodexStructureExtractionStore.getState();
    const projection = store.projection;
    if (!projection)
      throw new Error("No active codex structure extraction review");
    const scope = captureReviewEditScope(projection);
    const current = projection.proposals.find(
      (item) => item.proposalId === args.proposalId,
    );
    if (!current?.revisionId) {
      throw new Error(`Proposal ${args.proposalId} missing revisionId`);
    }
    assertProposalNotApplied(current, "rebind");
    const nextPayload = rebindBindCodexEntityPayload(
      current.proposal.payload,
      args.entityRef,
    );
    if (!nextPayload) {
      throw new Error(`Proposal ${args.proposalId} cannot be rebound`);
    }
    let result: { revisionId: string };
    try {
      result = await appendRevision({
        runId: projection.runId,
        projectId: projection.projectId,
        proposalId: args.proposalId,
        expectedCurrentRevisionId: current.revisionId,
        payloadJson: buildCodexReviewRevisionEnvelope({
          reviewPayload: nextPayload,
        }) as unknown as Readonly<Record<string, unknown>>,
        inheritReconciliationEnvelope: current.reconciliationEnvelopeDigest
          ? {
              parentRevisionId: current.revisionId,
              expectedEnvelopeDigest: current.reconciliationEnvelopeDigest,
            }
          : undefined,
        createdBy: CODEX_STRUCTURE_LEASE_OWNER,
      });
    } catch (error) {
      await resyncReviewAfterEditFailure(scope);
      throw error;
    }
    if (!writeScope.isCurrent()) return;
    const latest = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(latest, scope) || !latest) return;
    const before = latest;
    store.rebindProposal(args.proposalId, args.entityRef);
    const mid = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(mid, scope) || !mid) return;
    useCodexStructureExtractionStore.getState().setProjection({
      ...mid,
      proposals: mid.proposals.map((proposal) =>
        proposal.proposalId === args.proposalId
          ? { ...proposal, revisionId: result.revisionId, status: "unreviewed" }
          : proposal,
      ),
    });
    // Native が版を足すのは、自動の「適用不要」だった関係だけ。
    await adoptRevisedRelations(
      scope,
      new Set(
        before.relationProposals
          .filter((row) => row.applicability === "already-satisfied")
          .map((row) => row.proposalId),
      ),
      writeScope,
    );
    const after = useCodexStructureExtractionStore.getState().projection;
    if (after && reviewEditScopeMatches(after, scope)) {
      await persistNewlySatisfiedRelationDecisions(before, after, writeScope);
    }
  });
}

/**
 * 結び先の選び直しで Native が足した関係の新しい版を、その行だけ取り込む。対象は渡した行だけで、画面の
 * 全体は差し替えない（読んでいる間の別の判断や、共有された古い読み取りで巻き戻さない）。読めなくても
 * 投げない（結び先の保存は済んでいる。古い版への判断は Native が断り、その時に読み直す）。
 */
async function adoptRevisedRelations(
  scope: ReviewEditScope,
  candidates: ReadonlySet<string>,
  writeScope: ReviewWriteScope,
): Promise<void> {
  if (candidates.size === 0) return;
  const projection = useCodexStructureExtractionStore.getState().projection;
  if (!reviewEditScopeMatches(projection, scope) || !projection) return;
  const seen = new Map(
    projection.relationProposals.map((row) => [row.proposalId, row.revisionId]),
  );
  let refreshed: CodexStructureExtractionReviewProjection;
  try {
    refreshed = await getCodexStructureExtractionReview(
      scope.runId,
      {
        projectId: scope.projectId,
        workspacePath: scope.workspacePath ?? undefined,
        openRevision: scope.openRevision ?? undefined,
        folderId: scope.folderId ?? undefined,
      },
      { forceNative: true },
    );
  } catch {
    return;
  }
  if (!writeScope.isCurrent()) return;
  const current = useCodexStructureExtractionStore.getState().projection;
  if (!reviewEditScopeMatches(current, scope) || !current) return;
  const next = new Map(
    refreshed.relationProposals.map((row) => [row.proposalId, row]),
  );
  useCodexStructureExtractionStore.getState().setProjection({
    ...current,
    relationProposals: current.relationProposals.map((row) => {
      const revised = next.get(row.proposalId);
      // 読んでいる間に手元で版が進んだ行は、そのまま残す。
      return revised &&
        candidates.has(row.proposalId) &&
        revised.revisionId !== row.revisionId &&
        seen.get(row.proposalId) === row.revisionId
        ? revised
        : row;
    }),
  });
}

/** 待つ間に作業場が替わって書かなかった時だけ `false` を返す。 */
export async function reviseCodexStructureRelation(args: {
  readonly proposalId: string;
  readonly patch: {
    directionality?: "directed" | "symmetric";
    forwardLabel?: string;
    inverseLabel?: string | null;
  };
}): Promise<void | false> {
  const writeScope = captureReviewWriteScope();
  return enqueueProposalEdit(args.proposalId, async () => {
    if (!writeScope.isCurrent()) return false;
    const store = useCodexStructureExtractionStore.getState();
    const projection = store.projection;
    if (!projection)
      throw new Error("No active codex structure extraction review");
    const scope = captureReviewEditScope(projection);
    const current = projection.relationProposals.find(
      (item) => item.proposalId === args.proposalId,
    );
    if (!current?.revisionId) {
      throw new Error(`Relation ${args.proposalId} missing revisionId`);
    }
    assertRelationEditable(current, "revise");
    const nextPayload = patchCreateCodexRelationPayload(
      current.proposal.payload,
      args.patch,
    );
    if (!nextPayload) {
      throw new Error(`Relation ${args.proposalId} patch produced empty label`);
    }
    let result: { revisionId: string };
    try {
      result = await appendRevision({
        runId: projection.runId,
        projectId: projection.projectId,
        proposalId: args.proposalId,
        expectedCurrentRevisionId: current.revisionId,
        payloadJson: buildCodexReviewRevisionEnvelope({
          reviewPayload: nextPayload,
        }) as unknown as Readonly<Record<string, unknown>>,
        inheritReconciliationEnvelope: current.reconciliationEnvelopeDigest
          ? {
              parentRevisionId: current.revisionId,
              expectedEnvelopeDigest: current.reconciliationEnvelopeDigest,
            }
          : undefined,
        createdBy: CODEX_STRUCTURE_LEASE_OWNER,
      });
    } catch (error) {
      await resyncReviewAfterEditFailure(scope);
      throw error;
    }
    if (!writeScope.isCurrent()) return;
    const latest = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(latest, scope) || !latest) return;
    const before = latest;
    store.reviseRelationFields(args.proposalId, args.patch);
    const mid = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(mid, scope) || !mid) return;
    useCodexStructureExtractionStore.getState().setProjection({
      ...mid,
      relationProposals: mid.relationProposals.map((proposal) =>
        proposal.proposalId === args.proposalId
          ? { ...proposal, revisionId: result.revisionId, status: "unreviewed" }
          : proposal,
      ),
    });
    const after = useCodexStructureExtractionStore.getState().projection;
    if (after && reviewEditScopeMatches(after, scope)) {
      await persistNewlySatisfiedRelationDecisions(before, after, writeScope, {
        alreadyLockedProposalIds: [args.proposalId],
      });
    }
  });
}

/** 待つ間に作業場が替わって書かなかった時だけ `false` を返す。 */
export async function swapCodexStructureRelationEndpoints(args: {
  readonly proposalId: string;
}): Promise<void | false> {
  const writeScope = captureReviewWriteScope();
  return enqueueProposalEdit(args.proposalId, async () => {
    if (!writeScope.isCurrent()) return false;
    const store = useCodexStructureExtractionStore.getState();
    const projection = store.projection;
    if (!projection)
      throw new Error("No active codex structure extraction review");
    const scope = captureReviewEditScope(projection);
    const current = projection.relationProposals.find(
      (item) => item.proposalId === args.proposalId,
    );
    if (!current?.revisionId) {
      throw new Error(`Relation ${args.proposalId} missing revisionId`);
    }
    assertRelationEditable(current, "swap endpoints");
    const nextPayload = swapCreateCodexRelationEndpoints(
      current.proposal.payload,
    );
    let result: { revisionId: string };
    try {
      result = await appendRevision({
        runId: projection.runId,
        projectId: projection.projectId,
        proposalId: args.proposalId,
        expectedCurrentRevisionId: current.revisionId,
        payloadJson: buildCodexReviewRevisionEnvelope({
          reviewPayload: nextPayload,
        }) as unknown as Readonly<Record<string, unknown>>,
        inheritReconciliationEnvelope: current.reconciliationEnvelopeDigest
          ? {
              parentRevisionId: current.revisionId,
              expectedEnvelopeDigest: current.reconciliationEnvelopeDigest,
            }
          : undefined,
        createdBy: CODEX_STRUCTURE_LEASE_OWNER,
      });
    } catch (error) {
      await resyncReviewAfterEditFailure(scope);
      throw error;
    }
    if (!writeScope.isCurrent()) return;
    const latest = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(latest, scope) || !latest) return;
    const before = latest;
    store.swapRelationEndpoints(args.proposalId);
    const mid = useCodexStructureExtractionStore.getState().projection;
    if (!reviewEditScopeMatches(mid, scope) || !mid) return;
    useCodexStructureExtractionStore.getState().setProjection({
      ...mid,
      relationProposals: mid.relationProposals.map((proposal) =>
        proposal.proposalId === args.proposalId
          ? { ...proposal, revisionId: result.revisionId, status: "unreviewed" }
          : proposal,
      ),
    });
    const after = useCodexStructureExtractionStore.getState().projection;
    if (after && reviewEditScopeMatches(after, scope)) {
      await persistNewlySatisfiedRelationDecisions(before, after, writeScope, {
        alreadyLockedProposalIds: [args.proposalId],
      });
    }
  });
}
