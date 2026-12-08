import type { CreateCodexRelationProposal } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import { buildCodexRelationSemanticKey } from "./relationVocabulary";
import {
  matchExistingCodexRelation,
  type ExistingRelationCatalogRecord,
} from "./existingRelationMatcher";
import type {
  CodexEntityReviewProposal,
  CodexRelationReviewProposal,
  CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import {
  BLOCKED_REASON_RELATION_DUPLICATE,
  BLOCKED_REASON_RELATION_ENDPOINTS,
  BLOCKED_REASON_RELATION_SELF,
} from "./blockedReasons";

export const RELATION_ENDPOINT_BLOCKED_REASON =
  BLOCKED_REASON_RELATION_ENDPOINTS;
export const RELATION_ALREADY_SATISFIED_REASON =
  "既に同じ関係が登録されています（適用不要）";

function resolveEndpointEntryId(
  entity: CodexEntityReviewProposal | undefined,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
): string | null {
  if (!entity) return null;
  const binding = entity.proposal.payload.binding;
  if (binding.kind !== "bind-existing") return null;
  const hit = catalog?.entities.find((row) => row.ref === binding.entityRef);
  return hit?.sourceKey ?? binding.entityRef;
}

function findEntityForEndpoint(
  entities: readonly CodexEntityReviewProposal[],
  narrativeEntityId: string,
  dependencyProposalIds: readonly string[],
): CodexEntityReviewProposal | undefined {
  const byId = entities.find(
    (entity) => entity.proposal.payload.narrativeEntityId === narrativeEntityId,
  );
  if (byId) return byId;
  return entities.find((entity) =>
    dependencyProposalIds.includes(entity.proposalId),
  );
}

function resolveRelationEndpointEntities(args: {
  readonly relation: CreateCodexRelationProposal;
  readonly entities: readonly CodexEntityReviewProposal[];
}): {
  readonly subject: CodexEntityReviewProposal | undefined;
  readonly object: CodexEntityReviewProposal | undefined;
} {
  const deps = args.relation.dependencies.map((dep) => dep.proposalId);
  return {
    subject: findEntityForEndpoint(
      args.entities,
      args.relation.payload.subjectEntityId,
      deps,
    ),
    object: findEntityForEndpoint(
      args.entities,
      args.relation.payload.objectEntityId,
      deps,
    ),
  };
}

function resolveRelationEndpointSemanticId(
  entity: CodexEntityReviewProposal | undefined,
  catalog: CodexStructureCatalogSnapshot | null | undefined,
): string | null {
  if (!entity) return null;
  const binding = entity.proposal.payload.binding;
  if (binding.kind === "bind-existing") {
    return resolveEndpointEntryId(entity, catalog);
  }
  if (binding.kind === "create-new") return `new:${entity.proposalId}`;
  return null;
}

/**
 * Resolve Codex entry IDs for Relation endpoints when both are bind-existing.
 */
export function resolveRelationEndpointEntryIds(args: {
  readonly relation: CreateCodexRelationProposal;
  readonly entities: readonly CodexEntityReviewProposal[];
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
}): { readonly fromCodexId: string; readonly toCodexId: string } | null {
  const { subject, object } = resolveRelationEndpointEntities(args);
  const fromCodexId = resolveEndpointEntryId(subject, args.catalog);
  const toCodexId = resolveEndpointEntryId(object, args.catalog);
  if (!fromCodexId || !toCodexId) return null;
  return { fromCodexId, toCodexId };
}

export function buildRelationSemanticKeyForReview(args: {
  readonly projectId: string;
  readonly relation: CreateCodexRelationProposal;
  readonly entities: readonly CodexEntityReviewProposal[];
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
}): string | null {
  const endpoints = resolveRelationEndpointEntryIds(args);
  if (!endpoints) return null;
  const { relation } = args.relation.payload;
  return buildCodexRelationSemanticKey({
    projectId: args.projectId,
    fromCodexId: endpoints.fromCodexId,
    toCodexId: endpoints.toCodexId,
    relationType: relation.relationType,
    directionality: relation.directionality,
    forwardLabel: relation.forwardLabel,
    inverseLabel: relation.inverseLabel,
  });
}

function buildRelationSemanticKeyForDuplicateCheck(args: {
  readonly projectId: string;
  readonly relation: CreateCodexRelationProposal;
  readonly entities: readonly CodexEntityReviewProposal[];
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
}): string | null {
  const { subject, object } = resolveRelationEndpointEntities(args);
  const fromCodexId = resolveRelationEndpointSemanticId(subject, args.catalog);
  const toCodexId = resolveRelationEndpointSemanticId(object, args.catalog);
  if (!fromCodexId || !toCodexId) return null;
  const { relation } = args.relation.payload;
  return buildCodexRelationSemanticKey({
    projectId: args.projectId,
    fromCodexId,
    toCodexId,
    relationType: relation.relationType,
    directionality: relation.directionality,
    forwardLabel: relation.forwardLabel,
    inverseLabel: relation.inverseLabel,
  });
}

function entityReadyForRelation(
  entity: CodexEntityReviewProposal | undefined,
): boolean {
  // Endpoint may already exist outside this run (no proposal row).
  if (!entity) return true;
  if (entity.applicability === "blocked") return false;
  if (entity.proposal.payload.binding.kind === "unresolved") return false;
  return entity.status === "approved";
}

export function relationEndpointsReady(
  relation: Pick<CodexRelationReviewProposal, "proposal">,
  entities: readonly CodexEntityReviewProposal[],
): boolean {
  const byNarrativeId = new Map(
    entities.map((entity) => [
      entity.proposal.payload.narrativeEntityId,
      entity,
    ]),
  );
  const subject = byNarrativeId.get(relation.proposal.payload.subjectEntityId);
  const object = byNarrativeId.get(relation.proposal.payload.objectEntityId);
  for (const dep of relation.proposal.dependencies) {
    const entity = entities.find((item) => item.proposalId === dep.proposalId);
    if (entity && !entityReadyForRelation(entity)) return false;
  }
  return entityReadyForRelation(subject) && entityReadyForRelation(object);
}

/**
 * Recompute Relation applicability including existing-Relation semantic match.
 * Call after Entity binding resolve, Relation field/swap edits, approve, and Apply preflight.
 */
export function evaluateCodexRelationApplicability(args: {
  readonly relation: CodexRelationReviewProposal;
  readonly entities: readonly CodexEntityReviewProposal[];
  readonly projectId: string;
  readonly existingRelations: readonly ExistingRelationCatalogRecord[];
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
}): CodexRelationReviewProposal {
  const { relation, entities } = args;

  const semanticKey = buildRelationSemanticKeyForReview({
    projectId: args.projectId,
    relation: relation.proposal,
    entities,
    catalog: args.catalog,
  });
  const existingMatch = matchExistingCodexRelation(
    semanticKey,
    args.existingRelations,
  );
  if (existingMatch.status === "already-satisfied") {
    // 保留や却下の判断はそのまま表示し、作者が確認を終えられるようにする。
    const declined =
      relation.applicability !== "already-satisfied" &&
      (relation.status === "rejected" ||
        relation.status === "deferred" ||
        relation.status === "held");
    return {
      ...relation,
      applicability: declined ? "applicable" : "already-satisfied",
      existingRelationRef: existingMatch.existingRef,
      blockedReason: RELATION_ALREADY_SATISFIED_REASON,
      status: declined ? relation.status : "unreviewed",
      compiledOperation: null,
    };
  }

  const subject = entities.find(
    (entity) =>
      entity.proposal.payload.narrativeEntityId ===
      relation.proposal.payload.subjectEntityId,
  );
  const object = entities.find(
    (entity) =>
      entity.proposal.payload.narrativeEntityId ===
      relation.proposal.payload.objectEntityId,
  );
  const subjectEntryId = resolveEndpointEntryId(subject, args.catalog);
  const objectEntryId = resolveEndpointEntryId(object, args.catalog);
  if (subjectEntryId && subjectEntryId === objectEntryId) {
    return {
      ...relation,
      applicability: "blocked",
      existingRelationRef: undefined,
      blockedReason: BLOCKED_REASON_RELATION_SELF,
      status: relation.status === "approved" ? "unreviewed" : relation.status,
      compiledOperation: null,
    };
  }

  if (!relationEndpointsReady(relation, entities)) {
    return {
      ...relation,
      applicability: "blocked",
      existingRelationRef: undefined,
      blockedReason: RELATION_ENDPOINT_BLOCKED_REASON,
      status: relation.status === "approved" ? "unreviewed" : relation.status,
    };
  }

  return {
    ...relation,
    applicability: "applicable",
    existingRelationRef: undefined,
    blockedReason: undefined,
  };
}

export function rematchCodexRelationProposals(args: {
  readonly entities: readonly CodexEntityReviewProposal[];
  readonly relations: readonly CodexRelationReviewProposal[];
  readonly projectId: string;
  readonly existingRelations: readonly ExistingRelationCatalogRecord[];
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
}): readonly CodexRelationReviewProposal[] {
  const evaluated = args.relations.map((relation) =>
    evaluateCodexRelationApplicability({
      relation,
      entities: args.entities,
      projectId: args.projectId,
      existingRelations: args.existingRelations,
      catalog: args.catalog,
    }),
  );
  const owners = new Map<string, CodexRelationReviewProposal>();
  for (const relation of evaluated) {
    const key = buildRelationSemanticKeyForDuplicateCheck({
      projectId: args.projectId,
      relation: relation.proposal,
      entities: args.entities,
      catalog: args.catalog,
    });
    if (!key) continue;
    if (
      !relation.application &&
      !(
        relation.applicability === "applicable" &&
        relation.status === "approved"
      )
    ) {
      continue;
    }
    const owner = owners.get(key);
    if (
      !owner ||
      (relation.application && !owner.application) ||
      (Boolean(relation.application) === Boolean(owner.application) &&
        relation.proposalId < owner.proposalId)
    ) {
      owners.set(key, relation);
    }
  }
  return evaluated.map((relation) => {
    const key = buildRelationSemanticKeyForDuplicateCheck({
      projectId: args.projectId,
      relation: relation.proposal,
      entities: args.entities,
      catalog: args.catalog,
    });
    const owner = key ? owners.get(key) : undefined;
    if (
      !owner ||
      owner.proposalId === relation.proposalId ||
      relation.application ||
      relation.applicability !== "applicable"
    ) {
      return relation;
    }
    return {
      ...relation,
      applicability: "blocked" as const,
      blockedReason: BLOCKED_REASON_RELATION_DUPLICATE,
      status: relation.status === "approved" ? "unreviewed" : relation.status,
      compiledOperation: null,
    };
  });
}
